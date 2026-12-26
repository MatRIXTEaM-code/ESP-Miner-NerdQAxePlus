#include <stdio.h>

#include "esp_log.h"
#include "esp_wifi.h"
#include "diagnostics.h"
#include "events.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#include "alert_monitor_task.h"
#include "daily_log.h"
#include "discord.h"
#include "stratum/stratum_manager.h"
#include "global_state.h"
#include "history.h"
#include "nvs_config.h"
#include "connect.h"

static const char *TAG = "alert_mon";

#define MON_PERIOD_MS      30000
#define MON_WARMUP_S       3900    // let the 1 h average fill before judging a drop
#define MON_COOLDOWN_S     3600
#define MON_HOT_ASIC_C     70.0f
#define MON_HOT_VR_C       75.0f
#define MON_CHIP_MAX       8
#define MON_CHIP_MIN_ERR   1.5f    // % of a chip's work that is a hardware error, at least
#define MON_CHIP_RATIO     2.0f    // and at least this many times the average of the other chips
#define MON_CHIP_NEED      60      // consecutive 30 s checks (30 min) before it is called a pattern
#define MON_CHIP_COOLDOWN_S 21600
#define MON_FAN_MAX        2
#define MON_FAN_MIN_DUTY   30      // % the fan is being driven at, at least, before 0 rpm counts as a fault
#define MON_FAN_NEED       4       // consecutive 30 s checks (2 min)
#define MON_FAN_COOLDOWN_S 21600
#define MON_WEAK_RATIO     0.85f   // a chip hashing below this share of the other chips' average is weak
#define MON_WEAK_NEED      60      // consecutive 30 s checks (30 min)
#define MON_WEAK_COOLDOWN_S 21600
#define MON_TEMP_GAP_C     5.0f
#define MON_VIN_NEED       6       // consecutive 30 s checks out of range (3 min)
#define MON_VIN_COOLDOWN_S 21600
#define MON_WIFI_WEAK_DBM  -75     // weaker than this ...
#define MON_WIFI_NEED      20      // ... for 20 consecutive 30 s checks (10 min)
#define MON_WIFI_DROPS     4       // or this many Wi-Fi drops within 30 minutes
#define MON_WIFI_COOLDOWN_S 21600

void alert_monitor_task(void *pvParameters)
{
    int64_t lastDrop = 0, lastHot = 0, lastVr = 0;
    int chipStreak[MON_CHIP_MAX] = {0};
    int64_t lastChip[MON_CHIP_MAX] = {0};
    // pool tracking: a state must hold for two checks (60 s) before it is reported
    int poolCnt = 0; bool poolFb = false, poolSeen = false, poolPending = false, poolInit = false;
    int64_t poolDownSince = 0, poolLastEvt = 0, poolAlerted = 0;
    int64_t lastMaint = 0, lastMaintCheck = 0;
    int wdStage = 0;   // pool watchdog: 0 idle, 1 Wi-Fi was reconnected
    int fanStall[MON_FAN_MAX] = {0};
    int64_t lastFan[MON_FAN_MAX] = {0};
    bool chipCountChecked = false;
    float vinMax = 0.0f;
    int vinBad = 0;
    int64_t lastVin = 0;
    int wifiWeak = 0;
    int64_t lastWifi = 0;
    uint32_t discHist[60] = {0};
    int discIdx = 0;
    bool discFull = false;
    bool coinWarned = false;
    double coinMin[2] = {0, 0}, coinMax[2] = {0, 0};   // block difficulty seen per pool; a pool whose value jumps around mines several coins
    bool coinMulti[2] = {false, false};
    int weakStreak[MON_CHIP_MAX] = {0};
    int64_t lastWeak[MON_CHIP_MAX] = {0};

    while (true) {
        vTaskDelay(pdMS_TO_TICKS(MON_PERIOD_MS));

        if (POWER_MANAGEMENT_MODULE.isShutdown()) {
            continue;
        }

        int64_t now = esp_timer_get_time() / 1000000;
        char text[224];

        // ---- pool connection changes go into the events list (always) and, if alerts are on, to Discord ----
        if (STRATUM_MANAGER && now > 120) {
            int cnt = STRATUM_MANAGER->getNumConnectedPools();
            bool fb = STRATUM_MANAGER->isUsingFallback();
            if (!poolInit) { poolInit = true; poolCnt = cnt; poolFb = fb; poolSeen = cnt > 0; }   // first look: just remember
            if (cnt != poolCnt || fb != poolFb) {
                if (!poolPending) { poolPending = true; }                  // first sighting: wait one more check (60 s)
                else {
                    poolPending = false;
                    if (cnt > 0) { poolSeen = true; }
                    if (poolSeen) {
                        if (cnt == 0 && now - poolLastEvt > 600) { events_add("pool", "No pool connected"); poolLastEvt = now; }
                        else if (cnt > 0 && poolCnt == 0) { events_add("pool", "Pool connection restored"); }
                        else if (cnt > 0 && fb != poolFb) { events_add("pool", fb ? "Switched to the backup pool" : "Back on the primary pool"); }
                    }
                    poolDownSince = cnt == 0 ? now : 0;
                    poolCnt = cnt; poolFb = fb;
                }
            } else { poolPending = false; }
            // optional watchdog: no pool for N minutes -> reconnect Wi-Fi, then restart as a last resort
            if (poolCnt == 0 && poolSeen && poolDownSince && Config::isPoolWatchdog()) {
                int64_t lim = (int64_t) Config::getPoolWatchdogMin() * 60;
                if (wdStage == 0 && now - poolDownSince > lim) {
                    wdStage = 1;
                    events_add("pool", "Watchdog: no pool, reconnecting Wi-Fi");
                    esp_wifi_disconnect();
                } else if (wdStage == 1 && now - poolDownSince > lim * 2 && now > 3600) {
                    events_add("pool", "Watchdog: still no pool, restarting");
                    vTaskDelay(pdMS_TO_TICKS(1500));   // let the event reach the flush task
                    diag_note_restart(DIAG_CAUSE_STALL);
                    POWER_MANAGEMENT_MODULE.restart();
                }
            } else if (poolCnt > 0) { wdStage = 0; }
            if (poolCnt == 0 && poolSeen && poolDownSince && now - poolDownSince > 600 && now - poolAlerted > MON_COOLDOWN_S && Config::isHealthAlertEnabled()) {
                snprintf(text, sizeof(text), "No pool has been connected for over 10 minutes");
                ESP_LOGW(TAG, "%s", text);
                discordAlerter.sendHealthAlert(text);
                poolAlerted = now;
            }
        }

        // ---- fan failure: a fan that has turned before reads 0 rpm while it is being driven ----
        // (a fan that never turned, such as a second header with nothing plugged in, is ignored)
        {
            Board *fanBoard = SYSTEM_MODULE.getBoard();
            int nf = fanBoard ? fanBoard->getNumFans() : 0;
            if (nf > MON_FAN_MAX) { nf = MON_FAN_MAX; }
            uint16_t seen = Config::getFanSeen();
            for (int i = 0; i < nf; i++) {
                uint16_t rpm = POWER_MANAGEMENT_MODULE.getFanRPM(i);
                int duty = (int) POWER_MANAGEMENT_MODULE.getFanPerc(i);
                if (rpm > 0 && !(seen & (1u << i))) {
                    seen |= (1u << i);
                    Config::setFanSeen(seen);
                }
                bool stalled = rpm == 0 && (seen & (1u << i)) && duty >= MON_FAN_MIN_DUTY;
                fanStall[i] = stalled ? fanStall[i] + 1 : 0;
                if (fanStall[i] >= MON_FAN_NEED && (lastFan[i] == 0 || now - lastFan[i] > MON_FAN_COOLDOWN_S)) {
                    snprintf(text, sizeof(text), "Fan %d reads 0 rpm while it is running at %d%%. Check the fan and its connector.", i + 1, duty);
                    ESP_LOGW(TAG, "%s", text);
                    events_add("alert", text);
                    if (Config::isHealthAlertEnabled()) { discordAlerter.sendHealthAlert(text); }
                    lastFan[i] = now;
                }
            }
        }

        // ---- power supply: input voltage stuck low (or high) looks like chip errors and random restarts ----
        {
            Board *vb = SYSTEM_MODULE.getBoard();
            float vin = vb ? vb->getVin() : 0.0f;
            if (vin > 1.0f) {
                if (vin > vinMax) { vinMax = vin; }
                // nominal rail is guessed from the highest value seen: a 12 V supply or a 5 V one
                float lo = vinMax > 9.0f ? 11.2f : (vinMax > 4.0f ? 4.6f : 0.0f);
                float hi = vinMax > 9.0f ? 13.6f : (vinMax > 4.0f ? 5.6f : 0.0f);
                bool bad = now > 600 && lo > 0.0f && (vin < lo || vin > hi);
                vinBad = bad ? vinBad + 1 : 0;
                if (vinBad >= MON_VIN_NEED && (lastVin == 0 || now - lastVin > MON_VIN_COOLDOWN_S)) {
                    snprintf(text, sizeof(text), "Input voltage is %.2f V (expected %.1f to %.1f V). Check the power supply, its cable and the connector.", vin, lo, hi);
                    ESP_LOGW(TAG, "%s", text);
                    events_add("alert", text);
                    if (Config::isHealthAlertEnabled()) { discordAlerter.sendHealthAlert(text); }
                    lastVin = now;
                }
            }
        }

        // ---- Wi-Fi quality: weak signal for 10 minutes, or the link dropping again and again ----
        {
            wifi_ap_record_t ap;
            int rssi = (esp_wifi_sta_get_ap_info(&ap) == ESP_OK) ? ap.rssi : 0;
            wifiWeak = (rssi < 0 && rssi < MON_WIFI_WEAK_DBM) ? wifiWeak + 1 : 0;
            uint32_t discNow = connect_get_disconnect_count();
            uint32_t drops = 0;
            if (discFull) { drops = discNow - discHist[discIdx]; }
            discHist[discIdx] = discNow;
            discIdx = (discIdx + 1) % 60;
            if (discIdx == 0) { discFull = true; }
            bool weak = wifiWeak >= MON_WIFI_NEED, flap = discFull && drops >= MON_WIFI_DROPS;
            if ((weak || flap) && now > 600 && (lastWifi == 0 || now - lastWifi > MON_WIFI_COOLDOWN_S)) {
                if (flap) { snprintf(text, sizeof(text), "The Wi-Fi link dropped %u times in the last 30 minutes (signal %d dBm). Move the miner or the access point closer, or check for interference.", (unsigned) drops, rssi); }
                else { snprintf(text, sizeof(text), "The Wi-Fi signal has been weak for 10 minutes (%d dBm, better than -70 is good). Move the miner or the access point closer.", rssi); }
                ESP_LOGW(TAG, "%s", text);
                events_add("alert", text);
                if (Config::isHealthAlertEnabled()) { discordAlerter.sendHealthAlert(text); }
                lastWifi = now;
            }
        }

        // ---- pool coin guard: both pools known but on different networks (a failover would mine another coin) ----
        {
            coinbase_result_t c0 = STRATUM_MANAGER->getCoinbaseResult(0), c1 = STRATUM_MANAGER->getCoinbaseResult(1);
            double d0 = c0.block_height > 0 ? c0.network_difficulty : 0.0, d1 = c1.block_height > 0 ? c1.network_difficulty : 0.0;
            const double dd[2] = {d0, d1};
            for (int k = 0; k < 2; k++) {
                if (dd[k] <= 0.0) { continue; }
                if (coinMin[k] == 0.0 || dd[k] < coinMin[k]) { coinMin[k] = dd[k]; }
                if (dd[k] > coinMax[k]) { coinMax[k] = dd[k]; }
                if (!coinMulti[k] && coinMax[k] / coinMin[k] > 2.0) {
                    coinMulti[k] = true;
                    snprintf(text, sizeof(text), "Pool %d sends work for several coins (block difficulty %.3g to %.3g). That is a multi-coin pool, so the Lab's Bitcoin return figures do not apply to it.", k + 1, coinMin[k], coinMax[k]);
                    events_add("pool", text);   // a note in the event list only, no Discord message
                }
            }
            bool mismatch = d0 > 0.0 && d1 > 0.0 && (d0 / d1 < 0.5 || d0 / d1 > 2.0) && !coinMulti[0] && !coinMulti[1];
            if (mismatch && !coinWarned) {
                snprintf(text, sizeof(text), "Your two pools are on different networks (block difficulty %.3g and %.3g). If the miner switches pool, it will mine a different coin.", d0, d1);
                ESP_LOGW(TAG, "%s", text);
                events_add("pool", text);
                if (Config::isHealthAlertEnabled()) { discordAlerter.sendHealthAlert(text); }
                coinWarned = true;
            } else if (!mismatch && d0 > 0.0 && d1 > 0.0) { coinWarned = false; }
        }

        // ---- chips found at start-up: a board that mines with fewer chips than it has is easy to miss ----
        if (!chipCountChecked && now > 120) {
            chipCountChecked = true;
            Board *cb = SYSTEM_MODULE.getBoard();
            int found = cb ? cb->getChipsDetected() : 0, want = cb ? cb->getAsicCount() : 0;
            if (found > 0 && want > 0 && found != want) {
                snprintf(text, sizeof(text), "Only %d of %d ASIC chips answered at start-up. Re-seat the heatsink and check the board, then restart.", found, want);
                ESP_LOGW(TAG, "%s", text);
                events_add("alert", text);
                if (Config::isHealthAlertEnabled()) { discordAlerter.sendHealthAlert(text); }
            }
        }

        // ---- one chip hashing clearly less than the others (a cooler chip that is also slow points to a poor connection) ----
        {
            Board *wb = SYSTEM_MODULE.getBoard();
            int wc = wb ? wb->getAsicCount() : 0;
            if (wc >= 2 && wc <= MON_CHIP_MAX && now > 900) {
                float hr[MON_CHIP_MAX];
                for (int i = 0; i < wc; i++) { hr[i] = HASHRATE_MONITOR.getChipHashrate(i); }
                for (int i = 0; i < wc; i++) {
                    float others = 0.0f;
                    for (int j = 0; j < wc; j++) { if (j != i) { others += hr[j]; } }
                    others /= (wc - 1);
                    bool weak = others > 50.0f && hr[i] < others * MON_WEAK_RATIO;
                    weakStreak[i] = weak ? weakStreak[i] + 1 : (weakStreak[i] > 0 ? weakStreak[i] - 1 : 0);
                    if (weakStreak[i] >= MON_WEAK_NEED && (lastWeak[i] == 0 || now - lastWeak[i] > MON_WEAK_COOLDOWN_S)) {
                        float tOthers = 0.0f;
                        for (int j = 0; j < wc; j++) { if (j != i) { tOthers += wb->getChipTemp(j); } }
                        tOthers /= (wc - 1);
                        float gap = tOthers - wb->getChipTemp(i);
                        int pct = (int) ((1.0f - hr[i] / others) * 100.0f + 0.5f);
                        if (gap >= MON_TEMP_GAP_C) {
                            snprintf(text, sizeof(text), "ASIC chip #%d hashes %d%% below the others and runs %.0f C cooler. It may not be making full contact or may be failing. Check it when you service the board.", i + 1, pct, gap);
                        } else {
                            snprintf(text, sizeof(text), "ASIC chip #%d hashes %d%% below the others for over 30 minutes. Check its heatsink contact and paste.", i + 1, pct);
                        }
                        ESP_LOGW(TAG, "%s", text);
                        events_add("alert", text);
                        if (Config::isHealthAlertEnabled()) { discordAlerter.sendHealthAlert(text); }
                        lastWeak[i] = now;
                    }
                }
            }
        }

        if (!Config::isHealthAlertEnabled()) {
            continue;
        }

        // ---- slow decline from the 90-day log: checked hourly, reported at most once a week ----
        if (now > MON_WARMUP_S && now - lastMaintCheck > 3600) {
            lastMaintCheck = now;
            if ((lastMaint == 0 || now - lastMaint > 604800) && daily_log_maintenance(text, sizeof(text))) {
                ESP_LOGW(TAG, "%s", text);
                events_add("alert", "Maintenance looks due: efficiency or temperature has drifted worse");
                discordAlerter.sendHealthAlert(text);
                lastMaint = now;
            }
        }

        if (now > MON_WARMUP_S) {
            History *history = SYSTEM_MODULE.getHistory();
            double h10 = history ? history->getCurrentHashrate10m() : 0.0;   // GH/s
            double h1 = history ? history->getCurrentHashrate1h() : 0.0;
            if (h1 > 0.0 && h10 < h1 * 0.6 && (lastDrop == 0 || now - lastDrop > MON_COOLDOWN_S)) {
                snprintf(text, sizeof(text), "Hashrate dropped: 10 min average %.2f TH/s, 1 h average %.2f TH/s", h10 / 1000.0, h1 / 1000.0);
                ESP_LOGW(TAG, "%s", text);
                events_add("alert", text);
                discordAlerter.sendHealthAlert(text);
                lastDrop = now;
            }
        }

        float t = POWER_MANAGEMENT_MODULE.getChipTempMax();
        if (t >= MON_HOT_ASIC_C && (lastHot == 0 || now - lastHot > MON_COOLDOWN_S)) {
            snprintf(text, sizeof(text), "ASIC temperature is %.1f C", t);
            ESP_LOGW(TAG, "%s", text);
            events_add("alert", text);
                discordAlerter.sendHealthAlert(text);
            lastHot = now;
        }

        float vr = POWER_MANAGEMENT_MODULE.getVRTemp();
        if (vr >= MON_HOT_VR_C && (lastVr == 0 || now - lastVr > MON_COOLDOWN_S)) {
            snprintf(text, sizeof(text), "Voltage regulator temperature is %.1f C", vr);
            ESP_LOGW(TAG, "%s", text);
            events_add("alert", text);
                discordAlerter.sendHealthAlert(text);
            lastVr = now;
        }

        // one chip making clearly more hardware errors than its neighbours for a long time
        int chips = POWER_MANAGEMENT_MODULE.isShutdown() ? 0 : SYSTEM_MODULE.getBoard()->getAsicCount();
        if (chips >= 2 && chips <= MON_CHIP_MAX && now > 900) {
            float pct[MON_CHIP_MAX];
            for (int i = 0; i < chips; i++) {
                float ok = HASHRATE_MONITOR.getChipHashrate(i), bad = HASHRATE_MONITOR.getChipErrorRate(i);
                pct[i] = (ok + bad) > 0.0f ? bad / (ok + bad) * 100.0f : 0.0f;
            }
            for (int i = 0; i < chips; i++) {
                float others = 0.0f;
                for (int j = 0; j < chips; j++) { if (j != i) { others += pct[j]; } }
                others /= (chips - 1);
                bool weak = pct[i] >= MON_CHIP_MIN_ERR && pct[i] >= others * MON_CHIP_RATIO;
                chipStreak[i] = weak ? chipStreak[i] + 1 : (chipStreak[i] > 0 ? chipStreak[i] - 1 : 0);
                if (chipStreak[i] >= MON_CHIP_NEED && (lastChip[i] == 0 || now - lastChip[i] > MON_CHIP_COOLDOWN_S)) {
                    snprintf(text, sizeof(text), "ASIC chip #%d has made %.1f%% hardware errors for over 30 minutes (the other chips average %.1f%%). Check its heatsink contact and paste.", i + 1, pct[i], others);
                    ESP_LOGW(TAG, "%s", text);
                    events_add("alert", text);
                discordAlerter.sendHealthAlert(text);
                    lastChip[i] = now;
                }
            }
        }
    }
}

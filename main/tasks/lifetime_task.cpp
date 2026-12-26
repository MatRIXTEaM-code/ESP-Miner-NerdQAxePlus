#include <stdio.h>
#include "esp_log.h"
#include "esp_system.h"
#include "events.h"
#include "daily_log.h"
#include "change_journal.h"
#include "esp_wifi.h"
#include "connect.h"
#include "history.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#include "discord.h"
#include "global_state.h"
#include "lifetime_task.h"
#include "nvs_config.h"

static const char *TAG = "lifetime";

#define LIFE_KEY_UPTIME "life_uptime_s"
#define LIFE_KEY_SHARES "life_shares"
#define LIFE_KEY_MWH    "life_mwh"

#define LIFE_TICK_MS      60000
#define LIFE_SAVE_EVERY   30     // ticks (30 min)

static uint64_t s_baseUptime = 0, s_baseShares = 0, s_baseMwh = 0;
static volatile double s_sessionMwh = 0.0;
static volatile uint64_t s_sessionUptime = 0;

uint64_t lifetime_uptime_s() { return s_baseUptime + s_sessionUptime; }
uint64_t lifetime_shares() { return s_baseShares + (STRATUM_MANAGER ? STRATUM_MANAGER->getSharesAccepted() : 0); }
double   lifetime_energy_wh() { return (double) s_baseMwh / 1000.0 + s_sessionMwh / 1000.0; }

static void save()
{
    Config::cfgSetU64(LIFE_KEY_UPTIME, lifetime_uptime_s());
    Config::cfgSetU64(LIFE_KEY_SHARES, lifetime_shares());
    Config::cfgSetU64(LIFE_KEY_MWH, (uint64_t) (lifetime_energy_wh() * 1000.0));
}

void lifetime_task(void *pvParameters)
{
    s_baseUptime = Config::cfgGetU64(LIFE_KEY_UPTIME, 0);
    s_baseShares = Config::cfgGetU64(LIFE_KEY_SHARES, 0);
    s_baseMwh    = Config::cfgGetU64(LIFE_KEY_MWH, 0);
    ESP_LOGI(TAG, "lifetime so far: %llu s, %llu shares, %.1f Wh", (unsigned long long) s_baseUptime, (unsigned long long) s_baseShares, (double) s_baseMwh / 1000.0);

    {
        const char *why = "unknown";
        switch (esp_reset_reason()) {
            case ESP_RST_POWERON: why = "power on"; break;
            case ESP_RST_SW: why = "software restart"; break;
            case ESP_RST_PANIC: why = "crash (panic)"; break;
            case ESP_RST_INT_WDT: case ESP_RST_TASK_WDT: case ESP_RST_WDT: why = "watchdog"; break;
            case ESP_RST_BROWNOUT: why = "brownout"; break;
            case ESP_RST_EXT: why = "external reset"; break;
            default: break;
        }
        char t[64];
        snprintf(t, sizeof(t), "Started (%s)", why);
        events_add("boot", t);
    }
    double lastBest = -1.0;
    uint16_t lkgF = 0, lkgV = 0;     // settings being watched for last-known-good
    int64_t lkgSince = 0;

    int64_t last = esp_timer_get_time();
    int ticks = 0;
    while (true) {
        vTaskDelay(pdMS_TO_TICKS(LIFE_TICK_MS));
        int64_t now = esp_timer_get_time();
        double dt = (double) (now - last) / 1e6;
        last = now;
        s_sessionUptime = (uint64_t) (now / 1000000);
        float w = POWER_MANAGEMENT_MODULE.isShutdown() ? 0.0f : POWER_MANAGEMENT_MODULE.getPower();
        if (w > 0.0f && w < 1000.0f) {
            s_sessionMwh += (double) w * dt / 3.6;   // W x s -> mWh
        }
        {
            History *hist = SYSTEM_MODULE.getHistory();
            bool sd = POWER_MANAGEMENT_MODULE.isShutdown();
            // remember settings that have run for 24 h in a row (not during an eco window or pause)
            if (sd || Config::isEcoWinActive()) { lkgSince = 0; }
            else {
                uint16_t cf = Config::getAsicFrequency(0), cv = Config::getAsicVoltage(0);
                int64_t nowS = esp_timer_get_time() / 1000000;
                if (cf != lkgF || cv != lkgV || lkgSince == 0) { lkgF = cf; lkgV = cv; lkgSince = nowS; }
                else if (nowS - lkgSince >= 86400 && cf > 0 && cv > 0 && (cf != Config::getLkgFreq() || cv != Config::getLkgVolt())) {
                    Config::setLkg(cf, cv);
                }
            }
            double worstCe = -1.0;
            if (!sd) {
                Board *bd = SYSTEM_MODULE.getBoard();
                int nch = bd ? bd->getAsicCount() : 0;
                if (nch > 0 && nch <= 16) {
                    for (int ci = 0; ci < nch; ci++) {
                        double ok = HASHRATE_MONITOR.getChipHashrate(ci), bad = HASHRATE_MONITOR.getChipErrorRate(ci);
                        if (ok + bad > 0.0) { double pc = bad / (ok + bad) * 100.0; if (pc > worstCe) { worstCe = pc; } }
                    }
                }
            }
            {
                // per-chip error share and Wi-Fi quality for the daily log
                double chipCe[8];
                int nc = 0;
                if (!sd) {
                    Board *bd2 = SYSTEM_MODULE.getBoard();
                    int nch2 = bd2 ? bd2->getAsicCount() : 0;
                    if (nch2 > 8) { nch2 = 8; }
                    for (int ci = 0; ci < nch2; ci++) {
                        double ok = HASHRATE_MONITOR.getChipHashrate(ci), bad = HASHRATE_MONITOR.getChipErrorRate(ci);
                        chipCe[ci] = (ok + bad > 0.0) ? bad / (ok + bad) * 100.0 : -1.0;
                        nc = ci + 1;
                    }
                }
                wifi_ap_record_t ap;
                int rssi = (esp_wifi_sta_get_ap_info(&ap) == ESP_OK) ? ap.rssi : 0;
                daily_log_tick_ext(chipCe, nc, rssi, connect_get_disconnect_count());
                // change journal: fill in the numbers one hour after a change; revert guard
                double jg, jw, jc;
                journal_read_now(&jg, &jw, &jc);
                journal_tick(jg, jw, jc);
                uint16_t toF = 0, toV = 0;
                if (!sd && journal_guard_tick(jc, Config::getRevertGuardLimit10() / 10.0, Config::getAsicFrequency(0), Config::getAsicVoltage(0), &toF, &toV)) {
                    uint16_t fromF = Config::getAsicFrequency(0), fromV = Config::getAsicVoltage(0);
                    Config::setAsicVoltage(toV);
                    Config::setAsicFrequency(toF);
                    journal_note(fromF, fromV, toF, toV, JR_SRC_GUARD, jg, jw, jc);
                    char gm[200];
                    snprintf(gm, sizeof(gm), "Revert guard: chip errors stayed above %.1f%% for 30 minutes, so the setting went back from %u MHz / %u mV to %u MHz / %u mV.",
                             Config::getRevertGuardLimit10() / 10.0, (unsigned) fromF, (unsigned) fromV, (unsigned) toF, (unsigned) toV);
                    events_add("alert", gm);
                    if (Config::isHealthAlertEnabled()) { discordAlerter.sendHealthAlert(gm); }
                }
            }
            daily_log_tick(sd ? 0.0 : (double) POWER_MANAGEMENT_MODULE.getPower(), (hist && !sd) ? hist->getCurrentHashrate1m() : 0.0,
                           (double) POWER_MANAGEMENT_MODULE.getChipTempMax(), dt, STRATUM_MANAGER ? STRATUM_MANAGER->getSharesAccepted() : 0, worstCe);
        }
        if (STRATUM_MANAGER) {
            double b = (double) STRATUM_MANAGER->getBestDiff();
            if (lastBest >= 0.0 && b > lastBest) {
                char t[64];
                snprintf(t, sizeof(t), "New best share: %.4g", b);
                events_add("best", t);
            }
            lastBest = b;
        }
        if (++ticks >= LIFE_SAVE_EVERY) {
            ticks = 0;
            save();
        }
    }
}

#include <stdio.h>

#include "esp_log.h"
#include "events.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#include "alert_monitor_task.h"
#include "discord.h"
#include "global_state.h"
#include "history.h"
#include "nvs_config.h"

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

void alert_monitor_task(void *pvParameters)
{
    int64_t lastDrop = 0, lastHot = 0, lastVr = 0;
    int chipStreak[MON_CHIP_MAX] = {0};
    int64_t lastChip[MON_CHIP_MAX] = {0};

    while (true) {
        vTaskDelay(pdMS_TO_TICKS(MON_PERIOD_MS));

        if (!Config::isHealthAlertEnabled() || POWER_MANAGEMENT_MODULE.isShutdown()) {
            continue;
        }

        int64_t now = esp_timer_get_time() / 1000000;
        char text[224];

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

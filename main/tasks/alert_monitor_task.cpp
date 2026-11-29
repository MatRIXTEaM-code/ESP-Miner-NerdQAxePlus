#include <stdio.h>

#include "esp_log.h"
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

void alert_monitor_task(void *pvParameters)
{
    int64_t lastDrop = 0, lastHot = 0, lastVr = 0;

    while (true) {
        vTaskDelay(pdMS_TO_TICKS(MON_PERIOD_MS));

        if (!Config::isHealthAlertEnabled() || POWER_MANAGEMENT_MODULE.isShutdown()) {
            continue;
        }

        int64_t now = esp_timer_get_time() / 1000000;
        char text[128];

        if (now > MON_WARMUP_S) {
            History *history = SYSTEM_MODULE.getHistory();
            double h10 = history ? history->getCurrentHashrate10m() : 0.0;   // GH/s
            double h1 = history ? history->getCurrentHashrate1h() : 0.0;
            if (h1 > 0.0 && h10 < h1 * 0.6 && (lastDrop == 0 || now - lastDrop > MON_COOLDOWN_S)) {
                snprintf(text, sizeof(text), "Hashrate dropped: 10 min average %.2f TH/s, 1 h average %.2f TH/s", h10 / 1000.0, h1 / 1000.0);
                ESP_LOGW(TAG, "%s", text);
                discordAlerter.sendHealthAlert(text);
                lastDrop = now;
            }
        }

        float t = POWER_MANAGEMENT_MODULE.getChipTempMax();
        if (t >= MON_HOT_ASIC_C && (lastHot == 0 || now - lastHot > MON_COOLDOWN_S)) {
            snprintf(text, sizeof(text), "ASIC temperature is %.1f C", t);
            ESP_LOGW(TAG, "%s", text);
            discordAlerter.sendHealthAlert(text);
            lastHot = now;
        }

        float vr = POWER_MANAGEMENT_MODULE.getVRTemp();
        if (vr >= MON_HOT_VR_C && (lastVr == 0 || now - lastVr > MON_COOLDOWN_S)) {
            snprintf(text, sizeof(text), "Voltage regulator temperature is %.1f C", vr);
            ESP_LOGW(TAG, "%s", text);
            discordAlerter.sendHealthAlert(text);
            lastVr = now;
        }
    }
}

#include <time.h>

#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#include "diagnostics.h"
#include "fan_controller.h"
#include "global_state.h"
#include "nvs_config.h"
#include "schedule_task.h"

static const char *TAG = "schedule";

bool schedule_in_window(int minute_of_day, int start, int end)
{
    if (start == end) {
        return true;
    }
    if (start < end) {
        return minute_of_day >= start && minute_of_day < end;
    }
    // wraps past midnight, e.g. 22:00 -> 06:00
    return minute_of_day >= start || minute_of_day < end;
}

extern bool is_time_synced(void);

// Eco window: swap the saved frequency/voltage in and out. The normal values are parked in NVS
// while active, so a reboot inside the window still restores them afterwards.
// Change frequency and voltage one after the other, safe order: going down lowers the clock first,
// going up raises the voltage first. The power task polls once a second, so wait between the two.
static void eco_apply(uint16_t f, uint16_t v)
{
    uint16_t curF = Config::getAsicFrequency(0);
    if (f < curF) {
        Config::setAsicFrequency(f);
        vTaskDelay(pdMS_TO_TICKS(3000));
        Config::setAsicVoltage(v);
    } else {
        Config::setAsicVoltage(v);
        vTaskDelay(pdMS_TO_TICKS(3000));
        Config::setAsicFrequency(f);
    }
}

static void eco_window_step(int minute)
{
    if (!Config::isEcoWinEnabled()) {
        if (Config::isEcoWinActive()) {   // feature switched off while active: give the normal values back
            if (Config::getEcoWinNormalFreq() > 0 && Config::getEcoWinNormalVolt() > 0) {
                eco_apply(Config::getEcoWinNormalFreq(), Config::getEcoWinNormalVolt());
            }
            Config::setEcoWinActive(false);
            ESP_LOGW(TAG, "eco window disabled, normal settings restored");
        }
        return;
    }
    uint16_t ef = Config::getEcoWinFreq(), ev = Config::getEcoWinVolt();
    if (ef == 0 || ev == 0) {
        return;   // not configured
    }
    bool inside = schedule_in_window(minute, Config::getEcoWinStart(), Config::getEcoWinEnd());
    bool active = Config::isEcoWinActive();
    if (inside && !active) {
        uint16_t nf = Config::getAsicFrequency(0), nv = Config::getAsicVoltage(0);
        if (nf == 0 || nv == 0) {
            return;
        }
        Config::setEcoWinNormal(nf, nv);
        Config::setEcoWinActive(true);
        eco_apply(ef, ev);
        ESP_LOGW(TAG, "eco window started: %uMHz / %umV", ef, ev);
    } else if (!inside && active) {
        uint16_t nf = Config::getEcoWinNormalFreq(), nv = Config::getEcoWinNormalVolt();
        if (nf > 0 && nv > 0) {
            eco_apply(nf, nv);
        }
        Config::setEcoWinActive(false);
        ESP_LOGW(TAG, "eco window ended: back to %uMHz / %umV", nf, nv);
    }
}

static void quiet_fan_step(int minute)
{
    uint8_t cap = 0;
    if (Config::isQuietEnabled()) {
        uint16_t mx = Config::getQuietMax();
        if (mx >= 20 && mx <= 100 && schedule_in_window(minute, Config::getQuietStart(), Config::getQuietEnd())) {
            cap = (uint8_t) mx;
        }
    }
    FanController::setQuietCap(cap);
}

void schedule_task(void *pvParameters)
{
    // let the system settle (and NTP sync) before the first decision
    vTaskDelay(pdMS_TO_TICKS(60 * 1000));

    while (true) {
        vTaskDelay(pdMS_TO_TICKS(30 * 1000));

        // fail safe: with no valid clock keep mining as normal
        if (!is_time_synced()) {
            continue;
        }

        time_t now = 0;
        time(&now);
        struct tm tm_info;
        localtime_r(&now, &tm_info);
        int minute = tm_info.tm_hour * 60 + tm_info.tm_min;

        eco_window_step(minute);
        quiet_fan_step(minute);

        if (!Config::isScheduleEnabled()) {
            continue;
        }

        bool inside = schedule_in_window(minute, Config::getScheduleStart(), Config::getScheduleEnd());
        bool isDown = POWER_MANAGEMENT_MODULE.isShutdown();

        if (!inside && !isDown) {
            ESP_LOGW(TAG, "outside mining window (%02d:%02d), shutting down ASICs", tm_info.tm_hour, tm_info.tm_min);
            POWER_MANAGEMENT_MODULE.shutdown();
        } else if (inside && isDown) {
            ESP_LOGW(TAG, "mining window started (%02d:%02d), restarting", tm_info.tm_hour, tm_info.tm_min);
            diag_note_restart(DIAG_CAUSE_SCHEDULE);
            POWER_MANAGEMENT_MODULE.restart();
        }
    }
}

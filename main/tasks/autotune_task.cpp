#include <math.h>
#include <stdio.h>

#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#include "autotune_task.h"
#include "events.h"
#include "global_state.h"
#include "nvs_config.h"
#include "schedule_task.h"
#include <time.h>

static const char *TAG = "autotune";

static const int STEP_MV = 10;
static const int SETTLE_S = 600;      // each trial voltage is watched for 10 minutes
static const int MAX_DROP_MV = 100;   // never more than this below the board default

// average hardware-error share (%) over all chips right now
static double hw_error_pct()
{
    Board *b = SYSTEM_MODULE.getBoard();
    if (!b) { return 0.0; }
    double e = 0, t = 0;
    for (int i = 0; i < b->getAsicCount(); i++) {
        double h = HASHRATE_MONITOR.getChipHashrate(i), r = HASHRATE_MONITOR.getChipErrorRate(i);
        e += r; t += h + r;
    }
    return t > 0 ? e / t * 100.0 : 0.0;
}

// largest supported frequency strictly below f (0 if none)
static uint16_t next_lower_freq(uint16_t f)
{
    Board *b = SYSTEM_MODULE.getBoard();
    uint16_t best = 0;
    if (!b) { return 0; }
    for (uint32_t o : b->getFrequencyOptions()) {
        if (o < f && o > best) { best = (uint16_t) o; }
    }
    return best;
}

// smallest supported frequency above f that does not exceed limit (0 if none)
static uint16_t next_higher_freq(uint16_t f, uint16_t limit)
{
    Board *b = SYSTEM_MODULE.getBoard();
    uint16_t best = 0;
    if (!b) { return 0; }
    for (uint32_t o : b->getFrequencyOptions()) {
        if (o > f && o <= limit && (best == 0 || o < best)) { best = (uint16_t) o; }
    }
    return best;
}

static void note(const char *fmt, int a, int b)
{
    char t[64];
    snprintf(t, sizeof(t), fmt, a, b);
    events_add("setting", t);
    ESP_LOGW(TAG, "%s", t);
}

enum TuneState { T_IDLE, T_BASE, T_TRIAL, T_DONE };

void autotune_task(void *pvParameters)
{
    vTaskDelay(pdMS_TO_TICKS(120 * 1000));

    int overCount = 0, underCount = 0, hotCount = 0;
    TuneState st = T_IDLE;
    int vGood = 0, vTrial = 0, windowS = 0, samples = 0, bad4 = 0;
    double errSum = 0, baseErr = 0, recent[4] = {0, 0, 0, 0};
    uint64_t acc0 = 0, rej0 = 0;
    int64_t lastChangeS = 0;

    while (true) {
        vTaskDelay(pdMS_TO_TICKS(30 * 1000));

        Board *b = SYSTEM_MODULE.getBoard();
        if (!b || POWER_MANAGEMENT_MODULE.isShutdown() || Config::isEcoWinActive()) { overCount = 0; st = (st == T_DONE) ? T_DONE : T_IDLE; continue; }
        int64_t up = esp_timer_get_time() / 1000000;
        if (up < 900) { continue; }   // let the miner settle after boot

        // ---- power cap (optionally with a time-of-day window, like a heating thermostat) ----
        uint16_t cap = Config::getPowerCap();
        {
            uint16_t wcap = Config::getPowerCapWinW();
            time_t tnow = time(NULL);
            if (wcap >= 15 && tnow > 1700000000) {
                struct tm tmi;
                localtime_r(&tnow, &tmi);
                if (schedule_in_window(tmi.tm_hour * 60 + tmi.tm_min, Config::getPowerCapWinStart(), Config::getPowerCapWinEnd())) { cap = wcap; }
            }
        }
        double w = POWER_MANAGEMENT_MODULE.getPower();
        uint16_t origF = Config::getPowerCapOrigFreq();
        uint16_t curF = Config::getAsicFrequency(0);
        // soft thermal step-down: ease the frequency off before the hard overheat limit trips
        bool coolOK = true;
        if (Config::isThermalStep()) {
            float tmax = POWER_MANAGEMENT_MODULE.getChipTempMax();
            int limit = (int) Config::getOverheatTemp();
            hotCount = (tmax >= (float) (limit - 5)) ? hotCount + 1 : 0;
            coolOK = tmax < (float) (limit - 12);
            if (hotCount >= 3) {
                hotCount = 0;
                uint16_t nf = next_lower_freq(curF);
                if (curF > 0 && nf > 0) {
                    if (origF == 0) { Config::setPowerCapOrigFreq(curF); }
                    Config::setAsicFrequency(nf);
                    note("Thermal step-down: %d -> %d MHz", curF, nf);
                    st = T_IDLE;
                    lastChangeS = up;
                    underCount = 0;
                    continue;
                }
            }
        } else {
            hotCount = 0;
        }
        if (cap >= 15) {
            overCount = (w > cap * 1.02) ? overCount + 1 : 0;
            underCount = (w < cap * 0.85 || (origF > 0 && coolOK && Config::isThermalStep())) ? underCount + 1 : 0;
            if (overCount >= 3) {
                uint16_t nf = next_lower_freq(curF);
                overCount = 0;
                if (curF > 0 && nf > 0) {
                    if (origF == 0) { Config::setPowerCapOrigFreq(curF); }
                    Config::setAsicFrequency(nf);
                    note("Power cap: %d -> %d MHz", curF, nf);
                    st = T_IDLE;               // the baseline is no longer valid
                    lastChangeS = up;
                    continue;
                }
            }
        } else {
            overCount = 0;
            underCount = origF > 0 ? underCount + 1 : 0;
        }
        // step back up (never past where it was) once there is clear headroom for 5 minutes
        if (origF > 0 && underCount >= 10 && coolOK) {
            underCount = 0;
            if (curF >= origF) { Config::setPowerCapOrigFreq(0); }
            else {
                uint16_t nf = next_higher_freq(curF, origF);
                if (nf > 0 && (cap < 15 || w * (double) nf / (double) curF < cap * 0.97)) {
                    Config::setAsicFrequency(nf);
                    note("Power headroom: %d -> %d MHz", curF, nf);
                    st = T_IDLE;
                    lastChangeS = up;
                    continue;
                }
            }
        }

        // ---- auto-tune (undervolt) ----
        if (!Config::isAutoTune()) { st = T_IDLE; continue; }
        if (up - lastChangeS < 300) { continue; }
        if (st == T_DONE) { continue; }

        int curV = Config::getAsicVoltage(0);
        int floorV = b->getDefaultAsicVoltageMillis() - MAX_DROP_MV;
        if (floorV < b->getAbsMinAsicVoltageMillis()) { floorV = b->getAbsMinAsicVoltageMillis(); }
        if (curV <= 0) { continue; }

        double e = hw_error_pct();
        if (st == T_IDLE) {
            if (up < 1800) { continue; }                      // 30 min of uptime first
            if (POWER_MANAGEMENT_MODULE.getChipTempMax() >= 65.0f) { continue; }
            st = T_BASE; vGood = curV; windowS = 0; samples = 0; errSum = 0;
            acc0 = STRATUM_MANAGER ? STRATUM_MANAGER->getSharesAccepted() : 0;
            rej0 = STRATUM_MANAGER ? STRATUM_MANAGER->getSharesRejected() : 0;
            continue;
        }
        windowS += 30; errSum += e; samples++;
        recent[samples % 4] = e;

        if (st == T_TRIAL && samples >= 4) {                   // quick bail-out inside the trial window
            double m = (recent[0] + recent[1] + recent[2] + recent[3]) / 4.0;
            bad4 = (m > 3.0) ? bad4 + 1 : 0;
        }
        if (POWER_MANAGEMENT_MODULE.getChipTempMax() >= 70.0f && st == T_TRIAL) { bad4 = 99; }

        bool windowDone = windowS >= SETTLE_S;
        if (st == T_TRIAL && bad4 >= 2) { windowDone = true; }
        if (!windowDone) { continue; }

        double avgErr = samples ? errSum / samples : 0;
        uint64_t acc = STRATUM_MANAGER ? STRATUM_MANAGER->getSharesAccepted() - acc0 : 0;
        uint64_t rej = STRATUM_MANAGER ? STRATUM_MANAGER->getSharesRejected() - rej0 : 0;
        bool rejOk = (acc + rej < 20) || ((double) rej / (double) (acc + rej) <= 0.02);

        if (st == T_BASE) {
            baseErr = avgErr;
            if (!rejOk || avgErr > 1.5 || curV - STEP_MV < floorV) { st = T_DONE; note("Auto-tune: nothing to do at %d mV (floor %d mV)", curV, floorV); continue; }
            vTrial = curV - STEP_MV;
        } else {
            bool good = bad4 < 2 && rejOk && avgErr <= fmax(baseErr * 1.5, baseErr + 0.5) && avgErr < 1.5;
            if (good) {
                vGood = vTrial;
                if (vGood - STEP_MV < floorV) { st = T_DONE; note("Auto-tune finished: staying at %d mV (floor %d mV)", vGood, floorV); continue; }
                vTrial = vGood - STEP_MV;
            } else {
                Config::setAsicVoltage((uint16_t) vGood);
                st = T_DONE;
                note("Auto-tune finished: back to %d mV (%d mV was not stable)", vGood, vTrial);
                continue;
            }
        }
        Config::setAsicVoltage((uint16_t) vTrial);
        lastChangeS = up;
        st = T_TRIAL; windowS = 0; samples = 0; errSum = 0; bad4 = 0;
        acc0 = STRATUM_MANAGER ? STRATUM_MANAGER->getSharesAccepted() : 0;
        rej0 = STRATUM_MANAGER ? STRATUM_MANAGER->getSharesRejected() : 0;
        ESP_LOGI(TAG, "trial %d mV", vTrial);
    }
}

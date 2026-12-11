#include "handler_v2_metrics.h"

#include <stdio.h>
#include <stdlib.h>

#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_timer.h"

#include "global_state.h"
#include "tasks/lifetime_task.h"
#include "nvs_config.h"
#include "http_cors.h"
#include "http_utils.h"

static const char *TAG = "http_v2_metrics";

// append a gauge (HELP + TYPE + sample) to buf; stops silently when the buffer is full
static void gauge(char *buf, size_t cap, size_t *len, const char *name, const char *help, double value)
{
    if (*len >= cap) {
        return;
    }
    int n = snprintf(buf + *len, cap - *len, "# HELP %s %s\n# TYPE %s gauge\n%s %.6g\n", name, help, name, name, value);
    if (n > 0) {
        *len += (size_t) n;
        if (*len > cap) {
            *len = cap;
        }
    }
}

// one gauge family with a sample per ASIC chip: name{chip="0"} value
static void chip_gauge(char *buf, size_t cap, size_t *len, const char *name, const char *help, int chips, double (*value)(Board *, bool, int), Board *board, bool shutdown)
{
    for (int i = 0; i < chips; i++) {
        if (*len >= cap) {
            return;
        }
        int n = 0;
        if (i == 0) {
            n = snprintf(buf + *len, cap - *len, "# HELP %s %s\n# TYPE %s gauge\n", name, help, name);
            if (n > 0) {
                *len += (size_t) n;
            }
            if (*len >= cap) {
                return;
            }
        }
        n = snprintf(buf + *len, cap - *len, "%s{chip=\"%d\"} %.6g\n", name, i, value(board, shutdown, i));
        if (n > 0) {
            *len += (size_t) n;
            if (*len > cap) {
                *len = cap;
            }
        }
    }
}

static double chip_hashrate(Board *, bool shutdown, int i) { return !shutdown ? HASHRATE_MONITOR.getChipHashrate(i) : 0.0; }
static double chip_error_hashrate(Board *, bool shutdown, int i) { return !shutdown ? HASHRATE_MONITOR.getChipErrorRate(i) : 0.0; }
static double chip_error_percent(Board *, bool shutdown, int i)
{
    if (shutdown) {
        return 0.0;
    }
    double ok = HASHRATE_MONITOR.getChipHashrate(i), bad = HASHRATE_MONITOR.getChipErrorRate(i);
    return (ok + bad) > 0 ? bad / (ok + bad) * 100.0 : 0.0;
}

esp_err_t GET_V2_metrics(httpd_req_t *req)
{
    ConGuard g(http_server, req);

    if (is_network_allowed(req) != ESP_OK) {
        return httpd_resp_send_err(req, HTTPD_401_UNAUTHORIZED, "Unauthorized");
    }

    const size_t cap = 8192;
    char *buf = (char *) malloc(cap);
    if (!buf) {
        return httpd_resp_send_500(req);
    }
    size_t len = 0;

    Board   *board    = SYSTEM_MODULE.getBoard();
    History *history  = SYSTEM_MODULE.getHistory();
    bool     shutdown = POWER_MANAGEMENT_MODULE.isShutdown();

    double ghs   = !shutdown ? history->getCurrentHashrate1m() : 0.0;   // GH/s
    double watts = POWER_MANAGEMENT_MODULE.getPower();

    gauge(buf, cap, &len, "nerdqaxe_up", "1 when the metrics endpoint answers", 1);
    gauge(buf, cap, &len, "nerdqaxe_uptime_seconds", "Seconds since boot", (double) ((esp_timer_get_time() - SYSTEM_MODULE.getStartTime()) / 1000000));
    gauge(buf, cap, &len, "nerdqaxe_shutdown", "1 when the ASICs are shut down", shutdown ? 1 : 0);
    gauge(buf, cap, &len, "nerdqaxe_hashrate_1m_ghs", "Hashrate, 1 minute average, GH/s", ghs);
    gauge(buf, cap, &len, "nerdqaxe_hashrate_10m_ghs", "Hashrate, 10 minute average, GH/s", !shutdown ? history->getCurrentHashrate10m() : 0.0);
    gauge(buf, cap, &len, "nerdqaxe_hashrate_1h_ghs", "Hashrate, 1 hour average, GH/s", !shutdown ? history->getCurrentHashrate1h() : 0.0);
    gauge(buf, cap, &len, "nerdqaxe_power_watts", "Board power in watts", watts);
    gauge(buf, cap, &len, "nerdqaxe_efficiency_joules_per_th", "Board power divided by hashrate", ghs > 0 ? watts / (ghs / 1000.0) : 0.0);
    gauge(buf, cap, &len, "nerdqaxe_input_voltage_volts", "Input voltage", POWER_MANAGEMENT_MODULE.getVoltage() / 1000.0);
    gauge(buf, cap, &len, "nerdqaxe_input_current_amps", "Input current", POWER_MANAGEMENT_MODULE.getCurrent() / 1000.0);
    gauge(buf, cap, &len, "nerdqaxe_core_voltage_actual_volts", "Measured ASIC core voltage", board->getVout());
    gauge(buf, cap, &len, "nerdqaxe_frequency_mhz", "ASIC frequency", board->getAsicFrequency());
    gauge(buf, cap, &len, "nerdqaxe_asic_temperature_celsius", "Hottest ASIC temperature", POWER_MANAGEMENT_MODULE.getChipTempMax());
    gauge(buf, cap, &len, "nerdqaxe_vr_temperature_celsius", "Voltage regulator temperature", POWER_MANAGEMENT_MODULE.getVRTemp());
    gauge(buf, cap, &len, "nerdqaxe_fan0_rpm", "Fan 0 speed", POWER_MANAGEMENT_MODULE.getFanRPM(0));
    gauge(buf, cap, &len, "nerdqaxe_lifetime_uptime_seconds", "Total running time across reboots", (double) lifetime_uptime_s());
    gauge(buf, cap, &len, "nerdqaxe_lifetime_energy_wh", "Total energy used across reboots, Wh", lifetime_energy_wh());
    gauge(buf, cap, &len, "nerdqaxe_lifetime_shares_accepted", "Total accepted shares across reboots", (double) lifetime_shares());
    gauge(buf, cap, &len, "nerdqaxe_shares_accepted", "Shares accepted since boot", (double) STRATUM_MANAGER->getSharesAccepted());
    gauge(buf, cap, &len, "nerdqaxe_share_answer_ms", "Average time the pool takes to answer a share, in milliseconds", (double) STRATUM_MANAGER->getShareRttAvgMs());
    gauge(buf, cap, &len, "nerdqaxe_shares_rejected", "Shares rejected since boot", (double) STRATUM_MANAGER->getSharesRejected());
    gauge(buf, cap, &len, "nerdqaxe_best_difficulty", "Best share difficulty ever", (double) STRATUM_MANAGER->getBestDiff());
    gauge(buf, cap, &len, "nerdqaxe_eco_window_active", "1 while the eco window settings are applied", Config::isEcoWinActive() ? 1 : 0);

    gauge(buf, cap, &len, "nerdqaxe_chips_detected", "ASIC chips that answered at start-up", board->getChipsDetected());
    // per ASIC chip: lets Grafana spot one weak chip
    int chips = board->getAsicCount();
    if (chips > 0 && chips <= 16) {
        chip_gauge(buf, cap, &len, "nerdqaxe_chip_hashrate_ghs", "Valid hashrate per ASIC chip, GH/s", chips, chip_hashrate, board, shutdown);
        chip_gauge(buf, cap, &len, "nerdqaxe_chip_error_hashrate_ghs", "Hardware-error hashrate per ASIC chip, GH/s", chips, chip_error_hashrate, board, shutdown);
        chip_gauge(buf, cap, &len, "nerdqaxe_chip_error_percent", "Hardware errors as a percentage of all work per ASIC chip", chips, chip_error_percent, board, shutdown);
    }

    httpd_resp_set_type(req, "text/plain; version=0.0.4");
    esp_err_t r = httpd_resp_send(req, buf, (ssize_t) len);
    free(buf);
    (void) TAG;
    return r;
}

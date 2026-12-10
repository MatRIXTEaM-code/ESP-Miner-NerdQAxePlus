#include "mqtt_task.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "mqtt_client.h"

#include "crt_bundle.h"
#include "global_state.h"
#include "events.h"
#include "history.h"
#include "lifetime_task.h"
#include "nvs_config.h"

static const char *TAG = "mqtt";

static esp_mqtt_client_handle_t s_client = NULL;
static volatile bool s_connected = false;
static volatile bool s_needDiscovery = false;
static volatile int s_pendingCap = -1;       // power cap (W) received from the broker, applied by the task loop; -1 = none
static char s_capTopic[160] = {0};           // <base>/set/power_cap
static char s_roomTopic[160] = {0};          // <base>/set/room_temp
static volatile float s_roomT = 0;           // last room temperature received (deg C)
static volatile int64_t s_roomAt = 0;        // when it arrived (s since boot), 0 = none yet

bool mqtt_connected() { return s_connected; }

// one sensor the miner publishes: key inside the JSON state, shown name, unit, HA device class, HA state class
struct Sensor { const char *key; const char *name; const char *unit; const char *devClass; const char *stateClass; };
static const Sensor SENSORS[] = {
    {"hashrate_1m",   "Hashrate 1m",         "GH/s", NULL,          "measurement"},
    {"hashrate_10m",  "Hashrate 10m",        "GH/s", NULL,          "measurement"},
    {"hashrate_1h",   "Hashrate 1h",         "GH/s", NULL,          "measurement"},
    {"power",         "Power",               "W",    "power",       "measurement"},
    {"efficiency",    "Efficiency",          "J/TH", NULL,          "measurement"},
    {"input_voltage", "Input voltage",       "V",    "voltage",     "measurement"},
    {"input_current", "Input current",       "A",    "current",     "measurement"},
    {"core_voltage",  "Core voltage",        "V",    "voltage",     "measurement"},
    {"frequency",     "Frequency",           "MHz",  "frequency",   "measurement"},
    {"asic_temp",     "ASIC temperature",    "\xC2\xB0""C", "temperature", "measurement"},
    {"vr_temp",       "Regulator temperature", "\xC2\xB0""C", "temperature", "measurement"},
    {"fan1_rpm",      "Fan 1 speed",         "rpm",  NULL,          "measurement"},
    {"fan2_rpm",      "Fan 2 speed",         "rpm",  NULL,          "measurement"},
    {"shares_accepted", "Shares accepted",   NULL,   NULL,          "total_increasing"},
    {"shares_rejected", "Shares rejected",   NULL,   NULL,          "total_increasing"},
    {"best_difficulty", "Best difficulty",   NULL,   NULL,          "measurement"},
    {"share_answer_ms", "Pool answer time",  "ms",   "duration",    "measurement"},
    {"uptime",        "Uptime",              "s",    "duration",    "total_increasing"},
    {"lifetime_energy", "Energy used, ever", "Wh",   "energy",      "total_increasing"},
    {"wifi_rssi",     "Wi-Fi signal",        "dBm",  "signal_strength", "measurement"},
};

static char *dupstr(const char *s) { return strdup(s ? s : ""); }

static void on_event(void *, esp_event_base_t, int32_t id, void *event_data)
{
    if (id == MQTT_EVENT_CONNECTED) {
        s_connected = true;
        s_needDiscovery = true;
        ESP_LOGI(TAG, "connected");
    } else if (id == MQTT_EVENT_DATA) {
        // only the power cap topic is accepted, only when the owner switched control on, and only complete short messages
        esp_mqtt_event_handle_t ev = (esp_mqtt_event_handle_t) event_data;
        if (ev && s_capTopic[0] && ev->topic && ev->topic_len == (int) strlen(s_capTopic) && strncmp(ev->topic, s_capTopic, ev->topic_len) == 0
            && ev->current_data_offset == 0 && ev->data_len > 0 && ev->data_len < 8 && ev->data_len == ev->total_data_len) {
            char tmp[8];
            memcpy(tmp, ev->data, ev->data_len);
            tmp[ev->data_len] = 0;
            char *end = NULL;
            long v = strtol(tmp, &end, 10);
            if (end && *end == 0 && end != tmp && (v == 0 || (v >= 15 && v <= 300))) { s_pendingCap = (int) v; }
            else { ESP_LOGW(TAG, "ignored power cap value '%s'", tmp); }
        }
        else if (ev && s_roomTopic[0] && ev->topic && ev->topic_len == (int) strlen(s_roomTopic) && strncmp(ev->topic, s_roomTopic, ev->topic_len) == 0
            && ev->current_data_offset == 0 && ev->data_len > 0 && ev->data_len < 10 && ev->data_len == ev->total_data_len) {
            char tmp[10];
            memcpy(tmp, ev->data, ev->data_len);
            tmp[ev->data_len] = 0;
            char *end = NULL;
            float v = strtof(tmp, &end);
            if (end && *end == 0 && end != tmp && v >= -20.0f && v <= 50.0f) { s_roomT = v; s_roomAt = esp_timer_get_time() / 1000000; }
            else { ESP_LOGW(TAG, "ignored room temperature '%s'", tmp); }
        }
    } else if (id == MQTT_EVENT_DISCONNECTED) {
        s_connected = false;
        ESP_LOGW(TAG, "disconnected");
    }
}

static bool valid_topic_char(char c)
{
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '/';
}

// base topic: configured one, else nerdqaxe/<hostname> (cleaned up)
static void base_topic(char *out, size_t cap)
{
    char *t = Config::getMqttTopic();
    if (t && t[0]) {
        size_t n = 0;
        for (const char *p = t; *p && n + 1 < cap; p++) { if (valid_topic_char(*p)) { out[n++] = *p; } }
        out[n] = 0;
    } else {
        char *h = Config::getHostname();
        size_t n = snprintf(out, cap, "nerdqaxe/");
        for (const char *p = h ? h : "miner"; *p && n + 1 < cap; p++) { out[n++] = valid_topic_char(*p) && *p != '/' ? *p : '_'; }
        out[n] = 0;
        free(h);
    }
    free(t);
    // no trailing slash
    size_t l = strlen(out);
    while (l > 0 && out[l - 1] == '/') { out[--l] = 0; }
    if (l == 0) { strlcpy(out, "nerdqaxe/miner", cap); }
}

static void unique_id(char *out, size_t cap)
{
    const char *mac = SYSTEM_MODULE.getMacAddress();
    size_t n = snprintf(out, cap, "nerdqaxe_");
    for (const char *p = mac ? mac : "000000"; *p && n + 1 < cap; p++) { if (*p != ':') { out[n++] = *p; } }
    out[n] = 0;
}

static void publish_discovery(const char *base)
{
    char uid[40];
    unique_id(uid, sizeof(uid));
    char *host = Config::getHostname();
    if (host) { for (char *p = host; *p; p++) { if (*p == '"' || *p == '\\' || (unsigned char) *p < 32) { *p = '_'; } } }   // keep the JSON valid
    const char *model = SYSTEM_MODULE.getBoard() ? SYSTEM_MODULE.getBoard()->getDeviceModel() : "NerdQAxe";
    char *buf = (char *) malloc(1024);
    char *topic = (char *) malloc(160);
    if (!buf || !topic) { free(buf); free(topic); free(host); return; }

    for (size_t i = 0; i < sizeof(SENSORS) / sizeof(SENSORS[0]); i++) {
        const Sensor &s = SENSORS[i];
        snprintf(topic, 160, "homeassistant/sensor/%s/%s/config", uid, s.key);
        int n = snprintf(buf, 1024,
            "{\"name\":\"%s\",\"uniq_id\":\"%s_%s\",\"stat_t\":\"%s/state\",\"val_tpl\":\"{{ value_json.%s }}\","
            "\"avty_t\":\"%s/status\"",
            s.name, uid, s.key, base, s.key, base);
        if (s.unit) { n += snprintf(buf + n, 1024 - n, ",\"unit_of_meas\":\"%s\"", s.unit); }
        if (s.devClass) { n += snprintf(buf + n, 1024 - n, ",\"dev_cla\":\"%s\"", s.devClass); }
        if (s.stateClass) { n += snprintf(buf + n, 1024 - n, ",\"stat_cla\":\"%s\"", s.stateClass); }
        n += snprintf(buf + n, 1024 - n, ",\"ent_cat\":\"diagnostic\"");
        snprintf(buf + n, 1024 - n, ",\"dev\":{\"ids\":[\"%s\"],\"name\":\"%s\",\"mf\":\"NerdQAxe\",\"mdl\":\"%s\"}}", uid, host ? host : "miner", model);
        esp_mqtt_client_publish(s_client, topic, buf, 0, 1, 1);
        vTaskDelay(pdMS_TO_TICKS(20));   // let the client drain; keeps memory use low
    }
    // shutdown as a problem indicator
    snprintf(topic, 160, "homeassistant/binary_sensor/%s/shutdown/config", uid);
    snprintf(buf, 1024,
        "{\"name\":\"Shut down\",\"uniq_id\":\"%s_shutdown\",\"stat_t\":\"%s/state\",\"val_tpl\":\"{{ value_json.shutdown }}\","
        "\"payload_on\":\"1\",\"payload_off\":\"0\",\"dev_cla\":\"problem\",\"avty_t\":\"%s/status\","
        "\"dev\":{\"ids\":[\"%s\"],\"name\":\"%s\",\"mf\":\"NerdQAxe\",\"mdl\":\"%s\"}}",
        uid, base, base, uid, host ? host : "miner", model);
    esp_mqtt_client_publish(s_client, topic, buf, 0, 1, 1);
    // power cap as a number the user can change from Home Assistant; removed again when control is switched off
    snprintf(topic, 160, "homeassistant/number/%s/power_cap/config", uid);
    if (Config::isMqttCtl()) {
        snprintf(buf, 1024,
            "{\"name\":\"Power cap\",\"uniq_id\":\"%s_power_cap\",\"stat_t\":\"%s/state\",\"val_tpl\":\"{{ value_json.power_cap }}\","
            "\"cmd_t\":\"%s/set/power_cap\",\"min\":0,\"max\":300,\"step\":5,\"mode\":\"box\",\"unit_of_meas\":\"W\",\"dev_cla\":\"power\","
            "\"avty_t\":\"%s/status\",\"dev\":{\"ids\":[\"%s\"],\"name\":\"%s\",\"mf\":\"NerdQAxe\",\"mdl\":\"%s\"}}",
            uid, base, base, base, uid, host ? host : "miner", model);
        esp_mqtt_client_publish(s_client, topic, buf, 0, 1, 1);
    } else {
        esp_mqtt_client_publish(s_client, topic, "", 0, 1, 1);
    }
    free(buf); free(topic); free(host);
}

static void publish_state(const char *base)
{
    Board *board = SYSTEM_MODULE.getBoard();
    History *history = SYSTEM_MODULE.getHistory();
    if (!board || !history) { return; }
    bool shutdown = POWER_MANAGEMENT_MODULE.isShutdown();
    double ghs = !shutdown ? history->getCurrentHashrate1m() : 0.0;
    double watts = POWER_MANAGEMENT_MODULE.getPower();

    char *buf = (char *) malloc(1024);
    char *topic = (char *) malloc(160);
    if (!buf || !topic) { free(buf); free(topic); return; }
    snprintf(buf, 1024,
        "{\"hashrate_1m\":%.2f,\"hashrate_10m\":%.2f,\"hashrate_1h\":%.2f,\"power\":%.2f,\"efficiency\":%.2f,"
        "\"input_voltage\":%.2f,\"input_current\":%.2f,\"core_voltage\":%.3f,\"frequency\":%.0f,"
        "\"asic_temp\":%.1f,\"vr_temp\":%.1f,\"fan1_rpm\":%u,\"fan2_rpm\":%u,"
        "\"shares_accepted\":%llu,\"shares_rejected\":%llu,\"best_difficulty\":%llu,"
        "\"uptime\":%lld,\"lifetime_energy\":%.1f,\"wifi_rssi\":%d,\"power_cap\":%u,\"share_answer_ms\":%u,\"shutdown\":\"%d\"}",
        ghs, !shutdown ? history->getCurrentHashrate10m() : 0.0, !shutdown ? history->getCurrentHashrate1h() : 0.0,
        watts, ghs > 0 ? watts / (ghs / 1000.0) : 0.0,
        POWER_MANAGEMENT_MODULE.getVoltage() / 1000.0, POWER_MANAGEMENT_MODULE.getCurrent() / 1000.0,
        (double) board->getVout(), (double) board->getAsicFrequency(),
        (double) POWER_MANAGEMENT_MODULE.getChipTempMax(), (double) POWER_MANAGEMENT_MODULE.getVRTemp(),
        (unsigned) POWER_MANAGEMENT_MODULE.getFanRPM(0), (unsigned) POWER_MANAGEMENT_MODULE.getFanRPM(1),
        (unsigned long long) STRATUM_MANAGER->getSharesAccepted(), (unsigned long long) STRATUM_MANAGER->getSharesRejected(),
        (unsigned long long) STRATUM_MANAGER->getBestDiff(),
        (long long) ((esp_timer_get_time() - SYSTEM_MODULE.getStartTime()) / 1000000), lifetime_energy_wh(),
        SYSTEM_MODULE.get_wifi_rssi(), (unsigned) Config::getPowerCap(),
        (unsigned) STRATUM_MANAGER->getShareRttAvgMs(), shutdown ? 1 : 0);
    snprintf(topic, 160, "%s/state", base);
    esp_mqtt_client_publish(s_client, topic, buf, 0, 0, 0);
    free(buf); free(topic);
}

static void stop_client()
{
    if (s_client) {
        esp_mqtt_client_stop(s_client);
        esp_mqtt_client_destroy(s_client);
        s_client = NULL;
    }
    s_connected = false;
    s_capTopic[0] = 0;
    s_roomTopic[0] = 0;
    s_pendingCap = -1;
}

void mqtt_task(void *pvParameters)
{
    char *curUri = dupstr(""), *curUser = dupstr(""), *curPass = dupstr(""), *curBase = dupstr("");
    char *statusTopic = (char *) malloc(160);
    int64_t lastPublish = 0;

    while (true) {
        vTaskDelay(pdMS_TO_TICKS(2000));

        if (!Config::isMqttEnabled()) {
            if (s_client) { stop_client(); ESP_LOGI(TAG, "disabled"); }
            continue;
        }

        char *uri = Config::getMqttUri(), *user = Config::getMqttUser(), *pass = Config::getMqttPass();
        char base[96];
        base_topic(base, sizeof(base));

        bool bad = !uri || !(strncmp(uri, "mqtt://", 7) == 0 || strncmp(uri, "mqtts://", 8) == 0 || strncmp(uri, "ws://", 5) == 0 || strncmp(uri, "wss://", 6) == 0);
        bool changed = strcmp(uri ? uri : "", curUri) || strcmp(user ? user : "", curUser) || strcmp(pass ? pass : "", curPass) || strcmp(base, curBase);

        if (bad) {
            if (s_client) { stop_client(); }
        } else if (!s_client || changed) {
            stop_client();
            free(curUri); free(curUser); free(curPass); free(curBase);
            curUri = dupstr(uri); curUser = dupstr(user); curPass = dupstr(pass); curBase = dupstr(base);
            snprintf(statusTopic, 160, "%s/status", base);

            esp_mqtt_client_config_t cfg = {};
            cfg.broker.address.uri = curUri;
            if (strncmp(curUri, "mqtts://", 8) == 0 || strncmp(curUri, "wss://", 6) == 0) {
                cfg.broker.verification.crt_bundle_attach = crt_bundle_attach;
            }
            if (curUser[0]) { cfg.credentials.username = curUser; }
            if (curPass[0]) { cfg.credentials.authentication.password = curPass; }
            cfg.session.last_will.topic = statusTopic;
            cfg.session.last_will.msg = "offline";
            cfg.session.last_will.qos = 1;
            cfg.session.last_will.retain = 1;
            cfg.session.keepalive = 60;
            cfg.network.reconnect_timeout_ms = 15000;
            cfg.buffer.size = 1536;

            s_client = esp_mqtt_client_init(&cfg);
            if (s_client) {
                esp_mqtt_client_register_event(s_client, MQTT_EVENT_ANY, on_event, NULL);
                if (esp_mqtt_client_start(s_client) != ESP_OK) { ESP_LOGE(TAG, "start failed"); stop_client(); }
                else { ESP_LOGI(TAG, "started, base topic %s", base); }
            }
            lastPublish = 0;
        }
        free(uri); free(user); free(pass);

        if (!s_client || !s_connected) { continue; }

        if (s_needDiscovery) {
            s_needDiscovery = false;
            s_roomTopic[0] = 0;
            s_capTopic[0] = 0;   // a new connection starts without subscriptions: subscribe again below
            snprintf(statusTopic, 160, "%s/status", curBase);
            esp_mqtt_client_publish(s_client, statusTopic, "online", 0, 1, 1);
            if (Config::isMqttHa()) { publish_discovery(curBase); }
            lastPublish = 0;
        }

        // power cap control: subscribe only while the owner has switched it on
        {
            bool ctl = Config::isMqttCtl();
            if (ctl && !s_capTopic[0]) {
                snprintf(s_capTopic, sizeof(s_capTopic), "%s/set/power_cap", curBase);
                esp_mqtt_client_subscribe(s_client, s_capTopic, 1);
                ESP_LOGI(TAG, "control on: listening on %s", s_capTopic);
            } else if (!ctl && s_capTopic[0]) {
                esp_mqtt_client_unsubscribe(s_client, s_capTopic);
                s_capTopic[0] = 0;
                s_pendingCap = -1;
            }
            int want = s_pendingCap;
            if (Config::isMqttTh()) { s_pendingCap = -1; want = -1; }   // the thermostat owns the cap while it is on
            if (want >= 0) {
                s_pendingCap = -1;
                static int64_t lastCapWrite = 0;
                int64_t nowS = esp_timer_get_time() / 1000000;
                if (ctl && (uint16_t) want != Config::getPowerCap() && (lastCapWrite == 0 || nowS - lastCapWrite >= 60)) {
                    Config::setPowerCap((uint16_t) want);
                    Config::flush();
                    lastCapWrite = nowS;
                    char t[48];
                    snprintf(t, sizeof(t), "Power cap set to %d W from MQTT", want);
                    events_add("setting", t);
                    lastPublish = 0;   // report the new value at once
                }
            }
        }

        // room-temperature thermostat: nudge the power cap towards the target, at most every 10 minutes
        {
            bool th = Config::isMqttTh();
            if (th && !s_roomTopic[0]) {
                snprintf(s_roomTopic, sizeof(s_roomTopic), "%s/set/room_temp", curBase);
                esp_mqtt_client_subscribe(s_client, s_roomTopic, 1);
                ESP_LOGI(TAG, "thermostat on: listening on %s", s_roomTopic);
            } else if (!th && s_roomTopic[0]) {
                esp_mqtt_client_unsubscribe(s_client, s_roomTopic);
                s_roomTopic[0] = 0;
                s_roomAt = 0;
            }
            static int64_t lastAdj = 0;
            static bool staleNoted = false;
            int64_t nowS = esp_timer_get_time() / 1000000;
            if (th && s_roomAt > 0) {
                if (nowS - s_roomAt > 1200) {
                    if (!staleNoted) { events_add("setting", "Thermostat: no room temperature for 20 minutes, power cap left as it is"); staleNoted = true; }
                } else {
                    staleNoted = false;
                    if (lastAdj == 0 || nowS - lastAdj >= 600) {
                        int lo = Config::getMqttThMin(), hi = Config::getMqttThMax();
                        if (lo > hi) { lo = hi; }
                        int cur = Config::getPowerCap();
                        if (cur < lo || cur > hi) { cur = (cur == 0 || cur > hi) ? hi : lo; }
                        float err = Config::getMqttThTarget() / 10.0f - s_roomT;
                        int want2 = cur;
                        if (err > 0.3f) { want2 = cur + 10; }
                        else if (err < -0.3f) { want2 = cur - 10; }
                        if (want2 < lo) { want2 = lo; }
                        if (want2 > hi) { want2 = hi; }
                        if (want2 != (int) Config::getPowerCap()) {
                            Config::setPowerCap((uint16_t) want2);
                            Config::flush();
                            char t[72];
                            snprintf(t, sizeof(t), "Thermostat: room %.1f C, target %.1f C, power cap %d W", s_roomT, Config::getMqttThTarget() / 10.0f, want2);
                            events_add("setting", t);
                            lastPublish = 0;
                        }
                        lastAdj = nowS;
                    }
                }
            }
        }

        int64_t now = esp_timer_get_time() / 1000000;
        if (lastPublish == 0 || now - lastPublish >= Config::getMqttSeconds()) {
            publish_state(curBase);
            lastPublish = now;
        }
    }
}

#include "handler_snapshots.h"

#include <stdlib.h>
#include <string.h>

#include "esp_log.h"
#include "esp_timer.h"
#include "nvs_config.h"
#include "nvs.h"
#include "ArduinoJson.h"

#include "global_state.h"
#include "psram_allocator.h"
#include "http_cors.h"
#include "http_utils.h"

// Service snapshots: a short JSON list written by the web page (at most 3 entries, 3000 bytes)
// and kept on the miner in its own flash area, so they survive restarts and show on any device.
#define SNAP_MAX_BYTES 3000
#define SNAP_MAX_ITEMS 3

static const char *TAG = "snapshots";

esp_err_t GET_snapshots(httpd_req_t *req)
{
    ConGuard g(http_server, req);

    if (is_network_allowed(req) != ESP_OK) {
        return httpd_resp_send_err(req, HTTPD_401_UNAUTHORIZED, "Unauthorized");
    }
    httpd_resp_set_type(req, "application/json");
    if (set_cors_headers(req) != ESP_OK) {
        httpd_resp_send_500(req);
        return ESP_FAIL;
    }

    char *buf = (char *) malloc(SNAP_MAX_BYTES + 1);
    if (!buf) {
        httpd_resp_send_500(req);
        return ESP_FAIL;
    }
    size_t len = SNAP_MAX_BYTES;
    bool ok = false;
    nvs_handle_t h;
    if (nvs_open("snap", NVS_READONLY, &h) == ESP_OK) {
        ok = nvs_get_blob(h, "s", buf, &len) == ESP_OK && len > 0 && len <= SNAP_MAX_BYTES;
        nvs_close(h);
    }
    esp_err_t ret;
    if (ok) {
        buf[len] = '\0';
        ret = httpd_resp_send(req, buf, len);
    } else {
        ret = httpd_resp_send(req, "[]", 2);
    }
    free(buf);
    return ret;
}

esp_err_t PUT_snapshots(httpd_req_t *req)
{
    ConGuard g(http_server, req);

    if (is_network_allowed(req) != ESP_OK) {
        return httpd_resp_send_err(req, HTTPD_401_UNAUTHORIZED, "Unauthorized");
    }
    if (set_cors_headers(req) != ESP_OK) {
        httpd_resp_send_500(req);
        return ESP_FAIL;
    }
    if (validateOTP(req) != ESP_OK) {
        return ESP_FAIL;
    }
    if (req->content_len == 0 || req->content_len > SNAP_MAX_BYTES) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Snapshot list too large");
    }

    PSRAMAllocator allocator;
    JsonDocument doc(&allocator);
    esp_err_t err = getJsonData(req, doc);
    if (err != ESP_OK) {
        return err;
    }
    if (!doc.is<JsonArray>() || doc.as<JsonArray>().size() > SNAP_MAX_ITEMS) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Expected a list of at most 3 snapshots");
    }

    // store the cleaned-up JSON, not the raw request
    char *out = (char *) malloc(SNAP_MAX_BYTES + 1);
    if (!out) {
        httpd_resp_send_500(req);
        return ESP_FAIL;
    }
    size_t n = serializeJson(doc, out, SNAP_MAX_BYTES + 1);
    if (n == 0 || n > SNAP_MAX_BYTES) {
        free(out);
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Snapshot list too large");
    }
    nvs_handle_t h;
    esp_err_t e = nvs_open("snap", NVS_READWRITE, &h);
    if (e == ESP_OK) {
        e = nvs_set_blob(h, "s", out, n);
        if (e == ESP_OK) { e = nvs_commit(h); }
        nvs_close(h);
    }
    free(out);
    if (e != ESP_OK) {
        ESP_LOGE(TAG, "save failed: %s", esp_err_to_name(e));
        return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Could not save");
    }
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, "{\"ok\":true}", HTTPD_RESP_USE_STRLEN);
}

// Lab results to Discord. The web page sends one short line (for example "Sweep finished: ...").
// Only plain characters are passed on, at most one message per 15 seconds, and only when health alerts are on.
esp_err_t POST_notify(httpd_req_t *req)
{
    ConGuard g(http_server, req);

    if (is_network_allowed(req) != ESP_OK) {
        return httpd_resp_send_err(req, HTTPD_401_UNAUTHORIZED, "Unauthorized");
    }
    if (set_cors_headers(req) != ESP_OK) {
        httpd_resp_send_500(req);
        return ESP_FAIL;
    }
    if (validateOTP(req) != ESP_OK) {
        return ESP_FAIL;
    }
    if (req->content_len == 0 || req->content_len > 600) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Message too large");
    }

    PSRAMAllocator allocator;
    JsonDocument doc(&allocator);
    esp_err_t err = getJsonData(req, doc);
    if (err != ESP_OK) {
        return err;
    }
    const char *in = doc["text"].is<const char *>() ? doc["text"].as<const char *>() : nullptr;
    if (!in || !in[0]) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Missing text");
    }

    static int64_t lastUs = 0;
    int64_t nowUs = esp_timer_get_time();
    bool enabled = Config::isHealthAlertEnabled();
    if (!enabled || (lastUs != 0 && nowUs - lastUs < 15000000LL)) {
        httpd_resp_set_type(req, "application/json");
        return httpd_resp_send(req, "{\"sent\":false}", HTTPD_RESP_USE_STRLEN);
    }
    lastUs = nowUs;

    // keep plain printable characters only: the alert text is placed inside a JSON string
    char clean[180];
    size_t n = 0;
    for (const char *c = in; *c && n < sizeof(clean) - 1; c++) {
        unsigned char ch = (unsigned char) *c;
        if (ch >= 32 && ch < 127 && ch != '"' && ch != '\\' && ch != '`') {
            clean[n++] = (char) ch;
        } else if (ch == '\n') {
            clean[n++] = ' ';
        }
    }
    clean[n] = '\0';
    if (n == 0) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Empty text");
    }
    char msg[220];
    snprintf(msg, sizeof(msg), ":bar_chart: %s", clean);
    bool ok = discordAlerter.sendInfoMessage(msg);
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, ok ? "{\"sent\":true}" : "{\"sent\":false}", HTTPD_RESP_USE_STRLEN);
}

#include "handler_v2_power.h"

#include <string.h>

#include "esp_http_server.h"
#include "esp_log.h"

#include "ArduinoJson.h"
#include "diagnostics.h"
#include "global_state.h"
#include "http_cors.h"
#include "http_utils.h"
#include "psram_allocator.h"

static const char *TAG = "http_v2_power";

esp_err_t POST_V2_power(httpd_req_t *req)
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

    if (req->content_len == 0 || req->content_len > 128) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Bad request");
    }

    char buf[132];
    int got = 0;
    while (got < (int) req->content_len) {
        int r = httpd_req_recv(req, buf + got, req->content_len - got);
        if (r <= 0) {
            return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Bad request");
        }
        got += r;
    }
    buf[got] = 0;

    PSRAMAllocator allocator;
    JsonDocument doc(&allocator);
    if (deserializeJson(doc, buf) != DeserializationError::Ok || !doc["action"].is<const char *>()) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Bad request");
    }
    const char *action = doc["action"].as<const char *>();

    if (strcmp(action, "pause") == 0) {
        ESP_LOGW(TAG, "pause requested via API");
        httpd_resp_set_type(req, "application/json");
        httpd_resp_sendstr(req, "{\"paused\":true}");
        POWER_MANAGEMENT_MODULE.shutdown();
        return ESP_OK;
    }

    if (strcmp(action, "resume") == 0) {
        ESP_LOGW(TAG, "resume requested via API (restarting)");
        httpd_resp_set_type(req, "application/json");
        httpd_resp_sendstr(req, "{\"paused\":false,\"restarting\":true}");
        vTaskDelay(pdMS_TO_TICKS(1000));
        diag_note_restart(DIAG_CAUSE_USER);
        POWER_MANAGEMENT_MODULE.restart();
        return ESP_OK;
    }

    return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Unknown action");
}

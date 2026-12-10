#include "handler_mqtt.h"

#include <string.h>

#include "esp_http_server.h"
#include "esp_log.h"
#include "ArduinoJson.h"

#include "global_state.h"
#include "psram_allocator.h"
#include "nvs_config.h"
#include "http_cors.h"
#include "http_utils.h"
#include "tasks/mqtt_task.h"

esp_err_t GET_mqtt_info(httpd_req_t *req)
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

    char *uri = Config::getMqttUri();
    char *user = Config::getMqttUser();
    char *pass = Config::getMqttPass();
    char *topic = Config::getMqttTopic();

    PSRAMAllocator allocator;
    JsonDocument doc(&allocator);
    doc["enabled"] = Config::isMqttEnabled() ? 1 : 0;
    doc["uri"] = uri ? uri : "";
    doc["user"] = user ? user : "";
    doc["hasPassword"] = (pass && pass[0] != '\0');   // the password itself is never sent
    doc["topic"] = topic ? topic : "";
    doc["seconds"] = Config::getMqttSeconds();
    doc["ha"] = Config::isMqttHa() ? 1 : 0;
    doc["ctl"] = Config::isMqttCtl() ? 1 : 0;
    doc["th"] = Config::isMqttTh() ? 1 : 0;
    doc["thTarget"] = Config::getMqttThTarget() / 10.0;
    doc["thMin"] = Config::getMqttThMin();
    doc["thMax"] = Config::getMqttThMax();
    doc["connected"] = mqtt_connected() ? 1 : 0;

    esp_err_t ret = sendJsonResponse(req, doc);
    doc.clear();
    free(uri); free(user); free(pass); free(topic);
    return ret;
}

esp_err_t PATCH_mqtt(httpd_req_t *req)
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

    PSRAMAllocator allocator;
    JsonDocument doc(&allocator);
    esp_err_t err = getJsonData(req, doc);
    if (err != ESP_OK) {
        return err;
    }

    if (doc["uri"].is<const char*>()) {
        const char *u = doc["uri"].as<const char*>();
        if (u && u[0] && !(strncmp(u, "mqtt://", 7) == 0 || strncmp(u, "mqtts://", 8) == 0 || strncmp(u, "ws://", 5) == 0 || strncmp(u, "wss://", 6) == 0)) {
            return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "address must start with mqtt:// or mqtts://");
        }
        if (u && strlen(u) > 127) {
            return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "address too long");
        }
        Config::setMqttUri(u ? u : "");
    }
    if (doc["user"].is<const char*>()) {
        const char *v = doc["user"].as<const char*>();
        if (v && strlen(v) < 64) { Config::setMqttUser(v); }
    }
    // an empty or missing password leaves the stored one unchanged; send "-" to clear it
    if (doc["password"].is<const char*>()) {
        const char *v = doc["password"].as<const char*>();
        if (v && strcmp(v, "-") == 0) { Config::setMqttPass(""); }
        else if (v && v[0] && strlen(v) < 96) { Config::setMqttPass(v); }
    }
    if (doc["topic"].is<const char*>()) {
        const char *v = doc["topic"].as<const char*>();
        if (v && strlen(v) < 80) { Config::setMqttTopic(v); }
    }
    if (doc["seconds"].is<uint16_t>()) {
        uint16_t s = doc["seconds"].as<uint16_t>();
        if (s < 5 || s > 3600) {
            return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "seconds must be 5 to 3600");
        }
        Config::setMqttSeconds(s);
    }
    if (doc["ha"].is<bool>()) { Config::setMqttHa(doc["ha"].as<bool>()); }
    if (doc["ctl"].is<bool>()) { Config::setMqttCtl(doc["ctl"].as<bool>()); }
    if (doc["thTarget"].is<float>() || doc["thTarget"].is<int>()) {
        float t = doc["thTarget"].as<float>();
        if (t < 5.0f || t > 30.0f) {
            return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "target must be 5 to 30 degrees");
        }
        Config::setMqttThTarget((uint16_t) (t * 10.0f + 0.5f));
    }
    {
        uint16_t lo = doc["thMin"].is<uint16_t>() ? doc["thMin"].as<uint16_t>() : Config::getMqttThMin();
        uint16_t hi = doc["thMax"].is<uint16_t>() ? doc["thMax"].as<uint16_t>() : Config::getMqttThMax();
        if (doc["thMin"].is<uint16_t>() || doc["thMax"].is<uint16_t>()) {
            if (lo < 15 || hi > 300 || lo > hi) {
                return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "power limits must be 15 to 300 W with the lowest not above the highest");
            }
            Config::setMqttThMin(lo);
            Config::setMqttThMax(hi);
        }
    }
    if (doc["th"].is<bool>()) { Config::setMqttTh(doc["th"].as<bool>()); }
    if (doc["enabled"].is<bool>()) { Config::setMqttEnabled(doc["enabled"].as<bool>()); }

    doc.clear();
    Config::flush();
    httpd_resp_send_chunk(req, NULL, 0);
    return ESP_OK;
}

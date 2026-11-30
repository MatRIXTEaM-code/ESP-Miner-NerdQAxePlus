#include <string.h>

#include "esp_app_desc.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sdkconfig.h"

#include "diagnostics.h"
#include "global_state.h"
#include "improv_task.h"
#include "network/connect.h"
#include "nvs_config.h"

#if defined(CONFIG_ESP_CONSOLE_UART) && (CONFIG_ESP_CONSOLE_UART_NUM >= 0)
#include "driver/uart.h"

static const char *TAG = "improv";
static const uart_port_t PORT = (uart_port_t) CONFIG_ESP_CONSOLE_UART_NUM;

enum { ST_AUTH_REQ = 0x01, ST_AUTHORIZED = 0x02, ST_PROVISIONING = 0x03, ST_PROVISIONED = 0x04 };
enum { ER_NONE = 0x00, ER_INVALID_RPC = 0x01, ER_UNKNOWN_RPC = 0x02, ER_UNABLE = 0x03, ER_NOT_AUTH = 0x04 };
enum { PK_STATE = 0x01, PK_ERROR = 0x02, PK_RPC = 0x03, PK_RESULT = 0x04 };

static void send_packet(uint8_t type, const uint8_t *data, size_t len)
{
    uint8_t out[128];
    if (len > 100) { return; }
    memcpy(out, "IMPROV", 6);
    out[6] = 1; out[7] = type; out[8] = (uint8_t) len;
    if (len) { memcpy(out + 9, data, len); }
    uint8_t sum = 0;
    for (size_t i = 0; i < 9 + len; i++) { sum += out[i]; }
    out[9 + len] = sum;
    out[10 + len] = '\n';
    uart_write_bytes(PORT, (const char *) out, 11 + len);
}

static bool authorized()
{
    char ip[20];
    bool connected = connect_get_ip_addr(ip, sizeof(ip)) && ip[0] != '\0';
    return (esp_timer_get_time() / 1000000) < 90 || !connected;
}

static void send_state(uint8_t st) { send_packet(PK_STATE, &st, 1); }
static void send_error(uint8_t er) { send_packet(PK_ERROR, &er, 1); }

// RPC result: command, total length of the strings that follow, then each string as length + bytes
static void send_result(uint8_t cmd, const char *const *strs, int n)
{
    uint8_t body[100];
    size_t o = 2;
    for (int i = 0; i < n; i++) {
        size_t l = strlen(strs[i]);
        if (l > 40 || o + 1 + l > sizeof(body)) { l = 0; }
        body[o++] = (uint8_t) l;
        memcpy(body + o, strs[i], l);
        o += l;
    }
    body[0] = cmd;
    body[1] = (uint8_t) (o - 2);
    send_packet(PK_RESULT, body, o);
}

static void handle_rpc(const uint8_t *d, size_t len)
{
    if (len < 3) { send_error(ER_INVALID_RPC); return; }
    uint8_t cmd = d[0], dl = d[1];
    if ((size_t) dl + 3 != len) { send_error(ER_INVALID_RPC); return; }
    uint8_t sum = 0;
    for (size_t i = 0; i < (size_t) dl + 2; i++) { sum += d[i]; }
    if (sum != d[dl + 2]) { send_error(ER_INVALID_RPC); return; }
    const uint8_t *a = d + 2;

    switch (cmd) {
    case 0x02:   // request current state
        send_state(authorized() ? ST_AUTHORIZED : ST_AUTH_REQ);
        break;
    case 0x03: { // device information
        const esp_app_desc_t *app = esp_app_get_description();
        Board *bd = SYSTEM_MODULE.getBoard();
        const char *s[4] = {"NerdQAxe firmware", app ? app->version : "?", "ESP32-S3", bd ? bd->getDeviceModel() : "NerdQAxe"};
        send_result(cmd, s, 4);
        break;
    }
    case 0x01: { // Wi-Fi settings: ssid_len, ssid, pass_len, pass
        if (!authorized()) { send_error(ER_NOT_AUTH); break; }
        if (dl < 2) { send_error(ER_INVALID_RPC); break; }
        uint8_t sl = a[0];
        if (sl < 1 || sl > 32 || (size_t) sl + 2 > dl) { send_error(ER_INVALID_RPC); break; }
        uint8_t pl = a[1 + sl];
        if (pl > 63 || (size_t) sl + pl + 2 != dl || (pl != 0 && pl < 8)) { send_error(ER_INVALID_RPC); break; }
        char ssid[33], pass[64];
        memcpy(ssid, a + 1, sl); ssid[sl] = '\0';
        memcpy(pass, a + 2 + sl, pl); pass[pl] = '\0';
        send_state(ST_PROVISIONING);
        Config::setWifiSSID(ssid);
        Config::setWifiPass(pass);
        ESP_LOGI(TAG, "Wi-Fi settings received over serial, restarting to apply");
        vTaskDelay(pdMS_TO_TICKS(1500));          // let the config task write them
        send_state(ST_PROVISIONED);
        send_result(cmd, NULL, 0);
        vTaskDelay(pdMS_TO_TICKS(2500));
        diag_note_restart(DIAG_CAUSE_USER);
        POWER_MANAGEMENT_MODULE.restart();
        break;
    }
    default:
        send_error(ER_UNKNOWN_RPC);
    }
}

void improv_task(void *pvParameters)
{
    if (uart_driver_install(PORT, 512, 0, 0, NULL, 0) != ESP_OK) {
        ESP_LOGW(TAG, "uart driver not available, Improv off");
        vTaskDelete(NULL);
        return;
    }
    uint8_t buf[160];
    size_t n = 0;
    for (;;) {
        uint8_t b;
        if (uart_read_bytes(PORT, &b, 1, pdMS_TO_TICKS(200)) != 1) { continue; }
        if (n >= sizeof(buf)) { n = 0; }
        buf[n++] = b;
        // keep only bytes that can still be the start of a packet
        while (n > 0 && memcmp(buf, "IMPROV", n < 6 ? n : 6) != 0) { memmove(buf, buf + 1, --n); }
        if (n < 10) { continue; }
        size_t total = 10 + (size_t) buf[8];
        if (total > sizeof(buf)) { n = 0; continue; }
        if (n < total) { continue; }
        uint8_t sum = 0;
        for (size_t i = 0; i < total - 1; i++) { sum += buf[i]; }
        if (buf[6] == 1 && sum == buf[total - 1] && buf[7] == PK_RPC) { handle_rpc(buf + 9, buf[8]); }
        n = 0;
    }
}

#else
void improv_task(void *pvParameters) { vTaskDelete(NULL); }
#endif

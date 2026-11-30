#include <string.h>

#include "esp_app_desc.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sdkconfig.h"
#include "soc/soc_caps.h"

#include "diagnostics.h"
#include "global_state.h"
#include "improv_task.h"
#include "network/connect.h"
#include "nvs_config.h"

#include "driver/uart.h"
#if SOC_USB_SERIAL_JTAG_SUPPORTED
#include "driver/usb_serial_jtag.h"
#define IMPROV_HAS_USBJTAG 1
#endif

static const char *TAG = "improv";
static const uart_port_t PORT = UART_NUM_0;
enum { TX_UART = 0, TX_USB = 1 };
static int s_tx = TX_UART;       // where the last packet came from: answer there
static bool s_uart_ok = false, s_usb_ok = false;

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
#ifdef IMPROV_HAS_USBJTAG
    if (s_tx == TX_USB) { usb_serial_jtag_write_bytes(out, 11 + len, pdMS_TO_TICKS(50)); return; }
#endif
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

struct Parser { uint8_t buf[160]; size_t n = 0; };

static void feed(Parser &p, uint8_t b, int tx)
{
    s_tx = tx;
    if (p.n >= sizeof(p.buf)) { p.n = 0; }
    p.buf[p.n++] = b;
    // keep only bytes that can still be the start of a packet
    while (p.n > 0 && memcmp(p.buf, "IMPROV", p.n < 6 ? p.n : 6) != 0) { memmove(p.buf, p.buf + 1, --p.n); }
    if (p.n < 10) { return; }
    size_t total = 10 + (size_t) p.buf[8];
    if (total > sizeof(p.buf)) { p.n = 0; return; }
    if (p.n < total) { return; }
    uint8_t sum = 0;
    for (size_t i = 0; i < total - 1; i++) { sum += p.buf[i]; }
    if (p.buf[6] == 1 && sum == p.buf[total - 1] && p.buf[7] == PK_RPC) { handle_rpc(p.buf + 9, p.buf[8]); }
    p.n = 0;
}

void improv_task(void *pvParameters)
{
    s_uart_ok = uart_driver_install(PORT, 512, 0, 0, NULL, 0) == ESP_OK;
#ifdef IMPROV_HAS_USBJTAG
    {
        usb_serial_jtag_driver_config_t cfg = USB_SERIAL_JTAG_DRIVER_CONFIG_DEFAULT();
        s_usb_ok = usb_serial_jtag_driver_install(&cfg) == ESP_OK;
    }
#endif
    ESP_LOGI(TAG, "Improv listening: uart %d, usb %d", s_uart_ok, s_usb_ok);
    if (!s_uart_ok && !s_usb_ok) { vTaskDelete(NULL); return; }
    static Parser pu, pj;
    int64_t lastAnnounce = 0;
    for (;;) {
        uint8_t b;
        // Opening the serial port resets the chip, so the page's first question is lost during boot.
        // Announce the state every 2 s for the first 3 minutes so the page can pick us up.
        int64_t up = esp_timer_get_time() / 1000000;
        if (up < 180 && up - lastAnnounce >= 2 && authorized()) {
            lastAnnounce = up;
#ifdef IMPROV_HAS_USBJTAG
            if (s_usb_ok) { s_tx = TX_USB; send_state(ST_AUTHORIZED); }
#endif
            if (s_uart_ok) { s_tx = TX_UART; send_state(ST_AUTHORIZED); }
        }
        if (s_uart_ok && uart_read_bytes(PORT, &b, 1, pdMS_TO_TICKS(s_usb_ok ? 10 : 200)) == 1) { feed(pu, b, TX_UART); }
#ifdef IMPROV_HAS_USBJTAG
        if (s_usb_ok && usb_serial_jtag_read_bytes(&b, 1, pdMS_TO_TICKS(s_uart_ok ? 10 : 200)) == 1) { feed(pj, b, TX_USB); }
#endif
    }
}

#pragma once

#include <stdbool.h>
#include <stddef.h>

#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"

#include "esp_netif.h"
#include "esp_wifi_types.h"
#include "lwip/sys.h"
#include <arpa/inet.h>
#include <lwip/netdb.h>

/* Bits for the WiFi event group */
#define WIFI_CONNECTED_BIT BIT0
#define WIFI_FAIL_BIT BIT1

typedef enum
{
    WIFI_CONNECTED,
    WIFI_DISCONNECTED,
    WIFI_CONNECTING,
    WIFI_DISCONNECTING,
    WIFI_CONNECT_FAILED,
    WIFI_RETRYING,
} wifi_status_t;

/* Simple hook signature (no std::function etc.) */
typedef void (*WifiHookFn)();

void wifi_softap_on(void);
void wifi_softap_off(void);

/* Now returns the STA netif (useful for routing decisions) */
esp_netif_t *wifi_init(const char *wifi_ssid, const char *wifi_pass, const char *hostname);

/* Optional fixed IPv4 address for the Wi-Fi interface (call before wifi_init). dns may be empty = use the gateway.
 * If the address does not give a working connection within about 3 minutes, DHCP is used instead. */
bool wifi_set_static_ip(const char *ip, const char *mask, const char *gw, const char *dns);
/* only checks the values (used when settings are saved) */
bool wifi_static_ip_valid(const char *ip, const char *mask, const char *gw, const char *dns);

/* Optional backup network used when the primary keeps failing */
void wifi_set_backup(const char *ssid, const char *pass);
bool wifi_using_backup(void);

EventBits_t wifi_connect(void);
EventBits_t wifi_wait_connected_ms(TickType_t ticks);

void generate_ssid(char *ssid);

bool connect_get_ip_addr(char *buf, size_t buf_len);
const char *connect_get_mac_addr(void);
/* How many times the Wi-Fi link dropped since start. */
uint32_t connect_get_disconnect_count(void);

/* Netif getters */
esp_netif_t *wifi_get_sta_netif(void);
esp_netif_t *wifi_get_ap_netif(void);

/* Hooks for the NetworkManager */
void wifi_set_hook_got_ip(WifiHookFn fn);
void wifi_set_hook_disconnected(WifiHookFn fn);

/* WiFi scan */
#define WIFI_SCAN_MAX_APS 20

typedef struct {
    char ssid[33];
    int8_t rssi;
    wifi_auth_mode_t authmode;
} wifi_ap_record_simple_t;

esp_err_t wifi_scan(wifi_ap_record_simple_t *ap_records, uint16_t *ap_count);

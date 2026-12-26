#include "connect.h"

#include <string.h>

#include "esp_attr.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_wifi.h"

#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/task.h"

#include <netdb.h>

#include "esp_netif.h"
#include "events.h"
#include "lwip/err.h"

/* Implemented in main.cpp (C++ now, so linkage matches) */
void MINER_set_wifi_status(wifi_status_t status, uint16_t retry_count);
void MINER_set_ap_status(bool state);

static const char *TAG = "wifi";

#define WIFI_MAXIMUM_RETRY 5

static EventGroupHandle_t s_wifi_event_group = nullptr;

static int s_retry_num = 0;

static char s_ip_addr[20] = "0.0.0.0";
static char s_mac_addr[18] = {0};
static bool s_ip_valid = false;
static bool s_has_ssid = false;

/* Optional backup network: after a failed round of retries we alternate primary <-> backup */
static char s_pr_ssid[33] = {0}, s_pr_pass[64] = {0};
static char s_bk_ssid[33] = {0}, s_bk_pass[64] = {0};
static bool s_on_backup = false;

/* WiFi scan state */
static volatile bool s_is_scanning = false;
static volatile bool s_scan_suppress_reconnect = false;
static uint16_t s_scan_ap_count = 0;
static EXT_RAM_BSS_ATTR wifi_ap_record_t s_scan_ap_info[WIFI_SCAN_MAX_APS];

static esp_netif_t *s_netif_ap = nullptr;
static esp_netif_t *s_netif_sta = nullptr;

static bool s_inited = false;

/* Optional hooks used by NetworkManager */
static WifiHookFn s_hook_got_ip = nullptr;
static WifiHookFn s_hook_disconnected = nullptr;

/* ---- optional fixed address (Wi-Fi) ---- */
static bool s_static_wanted = false;
static bool s_static_active = false;
static bool s_static_guard_started = false;
static esp_ip4_addr_t s_sip, s_smask, s_sgw, s_sdns;

static bool ip_ok(const esp_ip4_addr_t &a) { return a.addr != 0 && a.addr != 0xFFFFFFFFu; }

static bool static_parse(const char *ip, const char *mask, const char *gw, const char *dns, esp_ip4_addr_t *oip,
                         esp_ip4_addr_t *omask, esp_ip4_addr_t *ogw, esp_ip4_addr_t *odns)
{
    if (!ip || !mask || !gw) {
        return false;
    }
    if (esp_netif_str_to_ip4(ip, oip) != ESP_OK || esp_netif_str_to_ip4(mask, omask) != ESP_OK ||
        esp_netif_str_to_ip4(gw, ogw) != ESP_OK) {
        return false;
    }
    if (dns && dns[0]) {
        if (esp_netif_str_to_ip4(dns, odns) != ESP_OK) {
            return false;
        }
    } else {
        *odns = *ogw;
    }
    // the mask must be a run of ones followed by zeros, address and gateway must be different and on the same network
    uint32_t m = __builtin_bswap32(omask->addr);   // network byte order to host order
    return m != 0 && (~m & (~m + 1)) == 0 && ip_ok(*oip) && ip_ok(*ogw) && oip->addr != ogw->addr &&
           (oip->addr & omask->addr) == (ogw->addr & omask->addr);
}

bool wifi_static_ip_valid(const char *ip, const char *mask, const char *gw, const char *dns)
{
    esp_ip4_addr_t a, b, c, d;
    return static_parse(ip, mask, gw, dns, &a, &b, &c, &d);
}

bool wifi_set_static_ip(const char *ip, const char *mask, const char *gw, const char *dns)
{
    s_static_wanted = static_parse(ip, mask, gw, dns, &s_sip, &s_smask, &s_sgw, &s_sdns);
    return s_static_wanted;
}

static void apply_static_ip(esp_netif_t *netif)
{
    if (!s_static_wanted || !netif) {
        return;
    }
    esp_err_t e = esp_netif_dhcpc_stop(netif);
    if (e != ESP_OK && e != ESP_ERR_ESP_NETIF_DHCP_ALREADY_STOPPED) {
        ESP_LOGW(TAG, "fixed address: could not stop DHCP (%s), using DHCP", esp_err_to_name(e));
        return;
    }
    esp_netif_ip_info_t info;
    memset(&info, 0, sizeof(info));
    info.ip = s_sip;
    info.netmask = s_smask;
    info.gw = s_sgw;
    if (esp_netif_set_ip_info(netif, &info) != ESP_OK) {
        ESP_LOGW(TAG, "fixed address: could not set it, using DHCP");
        esp_netif_dhcpc_start(netif);
        return;
    }
    esp_netif_dns_info_t dns;
    memset(&dns, 0, sizeof(dns));
    dns.ip.type = ESP_IPADDR_TYPE_V4;
    dns.ip.u_addr.ip4 = s_sdns;
    esp_netif_set_dns_info(netif, ESP_NETIF_DNS_MAIN, &dns);
    s_static_active = true;
    ESP_LOGI(TAG, "fixed address " IPSTR " set", IP2STR(&s_sip));
}

/* Safety net: once Wi-Fi is up with the fixed address, name resolution has to work within about 3 minutes.
 * If not (wrong gateway, wrong network), go back to DHCP so the miner stays reachable. */
static void static_guard_task(void *)
{
    for (int i = 0; i < 9; i++) {
        vTaskDelay(pdMS_TO_TICKS(20000));
        if (!s_static_active) {
            break;
        }
        struct addrinfo hints;
        memset(&hints, 0, sizeof(hints));
        hints.ai_family = AF_INET;
        struct addrinfo *res = nullptr;
        if (getaddrinfo("pool.ntp.org", nullptr, &hints, &res) == 0) {
            if (res) {
                freeaddrinfo(res);
            }
            ESP_LOGI(TAG, "fixed address works");
            vTaskDelete(NULL);
            return;
        }
    }
    if (s_static_active && s_netif_sta) {
        s_static_active = false;
        ESP_LOGW(TAG, "fixed address did not give a working connection, using DHCP");
        esp_netif_dhcpc_start(s_netif_sta);
        events_add("network", "Fixed address did not work, using DHCP until the next restart");
    }
    vTaskDelete(NULL);
}

/* with a fixed address the IP event is not always posted, so do what it would do */
static void static_ip_up()
{
    if (!s_static_active || s_ip_valid) {
        return;
    }
    snprintf(s_ip_addr, sizeof(s_ip_addr), IPSTR, IP2STR(&s_sip));
    s_ip_valid = true;
    ESP_LOGI(TAG, "WiFi fixed IP: %s", s_ip_addr);
    s_retry_num = 0;
    if (s_wifi_event_group) {
        xEventGroupSetBits(s_wifi_event_group, WIFI_CONNECTED_BIT);
    }
    MINER_set_wifi_status(WIFI_CONNECTED, 0);
    if (s_hook_got_ip) {
        s_hook_got_ip();
    }
}

void wifi_set_backup(const char *ssid, const char *pass)
{
    s_bk_ssid[0] = '\0';
    s_bk_pass[0] = '\0';
    if (ssid && ssid[0]) {
        strncpy(s_bk_ssid, ssid, sizeof(s_bk_ssid) - 1);
        s_bk_ssid[sizeof(s_bk_ssid) - 1] = '\0';
        if (pass) {
            strncpy(s_bk_pass, pass, sizeof(s_bk_pass) - 1);
            s_bk_pass[sizeof(s_bk_pass) - 1] = '\0';
        }
    }
}

bool wifi_using_backup(void)
{
    return s_on_backup;
}

/* Switch the STA config to the other network (backup <-> primary). Caller then connects. */
static void wifi_swap_network(void)
{
    s_on_backup = !s_on_backup;
    const char *ssid = s_on_backup ? s_bk_ssid : s_pr_ssid;
    const char *pass = s_on_backup ? s_bk_pass : s_pr_pass;

    wifi_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.sta.scan_method = WIFI_ALL_CHANNEL_SCAN;
    cfg.sta.sort_method = WIFI_CONNECT_AP_BY_SIGNAL;
    cfg.sta.pmf_cfg.capable = true;
    cfg.sta.pmf_cfg.required = false;
    cfg.sta.btm_enabled = 1;
    cfg.sta.rm_enabled = 1;
    strncpy((char *) cfg.sta.ssid, ssid, sizeof(cfg.sta.ssid) - 1);
    strncpy((char *) cfg.sta.password, pass, sizeof(cfg.sta.password) - 1);
    cfg.sta.threshold.authmode = (cfg.sta.password[0] == '\0') ? WIFI_AUTH_OPEN : WIFI_AUTH_WPA2_PSK;
    if (esp_wifi_set_config(WIFI_IF_STA, &cfg) != ESP_OK) {
        ESP_LOGW(TAG, "could not switch Wi-Fi network");
        s_on_backup = !s_on_backup;
        return;
    }
    ESP_LOGW(TAG, "Switching to %s Wi-Fi network", s_on_backup ? "backup" : "primary");
}

bool connect_get_ip_addr(char *buf, size_t buf_len)
{
    if (!buf || buf_len == 0) {
        return s_ip_valid;
    }
    /* Always NUL-terminate */
    strncpy(buf, s_ip_addr, buf_len);
    buf[buf_len - 1] = '\0';
    return s_ip_valid;
}

const char *connect_get_mac_addr(void)
{
    return s_mac_addr;
}

esp_netif_t *wifi_get_sta_netif(void)
{
    return s_netif_sta;
}
esp_netif_t *wifi_get_ap_netif(void)
{
    return s_netif_ap;
}

void wifi_set_hook_got_ip(WifiHookFn fn)
{
    s_hook_got_ip = fn;
}
void wifi_set_hook_disconnected(WifiHookFn fn)
{
    s_hook_disconnected = fn;
}

static volatile uint32_t s_disconnect_count = 0;
uint32_t connect_get_disconnect_count(void) { return s_disconnect_count; }

static void event_handler(void *arg, esp_event_base_t event_base, int32_t event_id, void *event_data)
{
    (void) arg;

    if (event_base == WIFI_EVENT && event_id == WIFI_EVENT_STA_START) {
        if (s_has_ssid) {
            esp_wifi_connect();
        }
        return;
    }

    if (event_base == WIFI_EVENT && event_id == WIFI_EVENT_SCAN_DONE) {
        s_scan_ap_count = WIFI_SCAN_MAX_APS;
        if (esp_wifi_scan_get_ap_records(&s_scan_ap_count, s_scan_ap_info) != ESP_OK) {
            ESP_LOGW(TAG, "esp_wifi_scan_get_ap_records failed");
            s_scan_ap_count = 0;
        }
        ESP_LOGI(TAG, "WiFi scan done: %u APs", (unsigned) s_scan_ap_count);
        s_is_scanning = false;
        return;
    }

    if (event_base == WIFI_EVENT && event_id == WIFI_EVENT_STA_DISCONNECTED) {
        s_disconnect_count++;
        /* Clear connected state */
        s_ip_valid = false;
        strncpy(s_ip_addr, "0.0.0.0", sizeof(s_ip_addr));
        s_ip_addr[sizeof(s_ip_addr) - 1] = '\0';

        if (s_wifi_event_group) {
            xEventGroupClearBits(s_wifi_event_group, WIFI_CONNECTED_BIT);
        }

        if (s_hook_disconnected) {
            s_hook_disconnected();
        }

        /* No SSID configured or scan in progress — don't reconnect */
        if (!s_has_ssid || s_scan_suppress_reconnect) {
            return;
        }

        /* Small backoff */
        vTaskDelay(pdMS_TO_TICKS(1000));

        if (s_retry_num < WIFI_MAXIMUM_RETRY) {
            esp_wifi_connect();
            s_retry_num++;
            ESP_LOGI(TAG, "Retrying WiFi connection...");
            MINER_set_wifi_status(WIFI_RETRYING, s_retry_num);
        } else {
            /* Signal initial failure so wifi_connect() can return */
            if (s_wifi_event_group) {
                xEventGroupSetBits(s_wifi_event_group, WIFI_FAIL_BIT);
            }
            ESP_LOGW(TAG, "Could not connect to WiFi (initial).");
            MINER_set_wifi_status(WIFI_CONNECT_FAILED, 0);

            /* Keep reconnecting indefinitely in background */
            s_retry_num = 0;
            if (s_bk_ssid[0] != '\0') {
                wifi_swap_network();
            }
            esp_wifi_connect();
        }
        return;
    }

    if (event_base == WIFI_EVENT && event_id == WIFI_EVENT_STA_CONNECTED && s_static_active) {
        static_ip_up();
        if (!s_static_guard_started) {
            s_static_guard_started = true;
            xTaskCreate(static_guard_task, "sip_guard", 4096, NULL, 1, NULL);
        }
        return;
    }

    if (event_base == IP_EVENT && event_id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *event = (ip_event_got_ip_t *) event_data;

        snprintf(s_ip_addr, sizeof(s_ip_addr), IPSTR, IP2STR(&event->ip_info.ip));
        s_ip_valid = true;

        ESP_LOGI(TAG, "WiFi got IP: %s", s_ip_addr);

        s_retry_num = 0;

        if (s_wifi_event_group) {
            xEventGroupSetBits(s_wifi_event_group, WIFI_CONNECTED_BIT);
        }

        MINER_set_wifi_status(WIFI_CONNECTED, 0);

        if (s_hook_got_ip) {
            s_hook_got_ip();
        }
        return;
    }
}

EventBits_t wifi_wait_connected_ms(TickType_t ticks)
{
    if (!s_wifi_event_group) {
        return 0;
    }
    return xEventGroupWaitBits(s_wifi_event_group, WIFI_CONNECTED_BIT, pdFALSE, pdFALSE, ticks);
}

static void generate_ssid_impl(char *ssid)
{
    uint8_t mac[6];
    esp_wifi_get_mac(WIFI_IF_AP, mac);
    snprintf(ssid, 32, "Nerdaxe_%02X%02X", mac[4], mac[5]);
}

void generate_ssid(char *ssid)
{
    generate_ssid_impl(ssid);
}

static esp_netif_t *wifi_init_softap(void)
{
    esp_netif_t *esp_netif_ap = esp_netif_create_default_wifi_ap();

    char ssid_with_mac[13] = {0};
    generate_ssid_impl(ssid_with_mac);

    wifi_config_t wifi_ap_config;
    memset(&wifi_ap_config, 0, sizeof(wifi_ap_config));

    strncpy((char *) wifi_ap_config.ap.ssid, ssid_with_mac, sizeof(wifi_ap_config.ap.ssid));
    wifi_ap_config.ap.ssid_len = strlen(ssid_with_mac);
    wifi_ap_config.ap.channel = 1;
    wifi_ap_config.ap.max_connection = 30;
    wifi_ap_config.ap.authmode = WIFI_AUTH_OPEN;

    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_AP, &wifi_ap_config));

    return esp_netif_ap;
}

void wifi_softap_off(void)
{
    ESP_LOGI(TAG, "WiFi AP off (STA only)");
    esp_err_t err = esp_wifi_set_mode(WIFI_MODE_STA);
    if (err != ESP_OK && err != ESP_ERR_WIFI_STOP_STATE) {
        ESP_ERROR_CHECK(err);
    }
    MINER_set_ap_status(false);
}

void wifi_softap_on(void)
{
    ESP_LOGI(TAG, "WiFi AP on (APSTA)");
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_APSTA));
    MINER_set_ap_status(true);
}

static esp_netif_t *wifi_init_sta(const char *wifi_ssid, const char *wifi_pass)
{
    esp_netif_t *esp_netif_sta = esp_netif_create_default_wifi_sta();

    wifi_config_t wifi_sta_config;
    memset(&wifi_sta_config, 0, sizeof(wifi_sta_config));

    /* Keep it simple: scan & connect parameters */
    wifi_sta_config.sta.scan_method = WIFI_ALL_CHANNEL_SCAN;
    wifi_sta_config.sta.sort_method = WIFI_CONNECT_AP_BY_SIGNAL;
    wifi_sta_config.sta.pmf_cfg.capable = true;
    wifi_sta_config.sta.pmf_cfg.required = false;
    wifi_sta_config.sta.btm_enabled = 1;
    wifi_sta_config.sta.rm_enabled = 1;

    /* Copy credentials */
    s_has_ssid = (wifi_ssid && wifi_ssid[0] != '\0');
    strncpy(s_pr_ssid, wifi_ssid ? wifi_ssid : "", sizeof(s_pr_ssid) - 1);
    strncpy(s_pr_pass, wifi_pass ? wifi_pass : "", sizeof(s_pr_pass) - 1);
    strncpy((char *) wifi_sta_config.sta.ssid, wifi_ssid, sizeof(wifi_sta_config.sta.ssid));
    wifi_sta_config.sta.ssid[sizeof(wifi_sta_config.sta.ssid) - 1] = '\0';

    strncpy((char *) wifi_sta_config.sta.password, wifi_pass, sizeof(wifi_sta_config.sta.password));
    wifi_sta_config.sta.password[sizeof(wifi_sta_config.sta.password) - 1] = '\0';

    /* Allow open networks if password empty */
    if (wifi_sta_config.sta.password[0] == '\0') {
        wifi_sta_config.sta.threshold.authmode = WIFI_AUTH_OPEN;
        ESP_LOGI(TAG, "WiFi password empty -> allow open networks");
    } else {
        wifi_sta_config.sta.threshold.authmode = WIFI_AUTH_WPA2_PSK;
    }

    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &wifi_sta_config));
    return esp_netif_sta;
}

esp_netif_t *wifi_init(const char *wifi_ssid, const char *wifi_pass, const char *hostname)
{
    if (!s_wifi_event_group) {
        s_wifi_event_group = xEventGroupCreate();
    }

    strncpy(s_ip_addr, "0.0.0.0", sizeof(s_ip_addr));
    s_ip_addr[sizeof(s_ip_addr) - 1] = '\0';
    s_ip_valid = false;

    if (!s_inited) {
        esp_event_handler_instance_t instance_any_id;
        esp_event_handler_instance_t instance_got_ip;

        ESP_ERROR_CHECK(
            esp_event_handler_instance_register(WIFI_EVENT, ESP_EVENT_ANY_ID, &event_handler, nullptr, &instance_any_id));

        ESP_ERROR_CHECK(
            esp_event_handler_instance_register(IP_EVENT, IP_EVENT_STA_GOT_IP, &event_handler, nullptr, &instance_got_ip));

        wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();

        esp_err_t err = esp_wifi_init(&cfg);
        if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
            ESP_ERROR_CHECK(err);
        }

        s_inited = true;
    }

    wifi_softap_on();

    /* Create AP/STA netifs (only once) */
    if (!s_netif_ap) {
        s_netif_ap = wifi_init_softap();
    }
    if (!s_netif_sta) {
        s_netif_sta = wifi_init_sta(wifi_ssid, wifi_pass);
        apply_static_ip(s_netif_sta);
    }

    esp_err_t err = esp_wifi_start();
    if (err != ESP_OK && err != ESP_ERR_WIFI_CONN) {
        ESP_ERROR_CHECK(err);
    }

    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));

    if (s_netif_sta) {
        err = esp_netif_set_hostname(s_netif_sta, hostname);
        if (err != ESP_OK) {
            ESP_LOGW(TAG, "esp_netif_set_hostname failed: %s", esp_err_to_name(err));
        } else {
            ESP_LOGI(TAG, "Hostname: %s", hostname);
        }
    }

    uint8_t mac[6];
    ESP_ERROR_CHECK(esp_wifi_get_mac(WIFI_IF_STA, mac));
    snprintf(s_mac_addr, sizeof(s_mac_addr), "%02X:%02X:%02X:%02X:%02X:%02X", mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);

    return s_netif_sta;
}

esp_err_t wifi_scan(wifi_ap_record_simple_t *ap_records, uint16_t *ap_count)
{
    if (!ap_records || !ap_count) return ESP_ERR_INVALID_ARG;

    if (s_is_scanning) {
        ESP_LOGW(TAG, "WiFi scan already in progress");
        return ESP_ERR_INVALID_STATE;
    }

    ESP_LOGI(TAG, "Starting WiFi scan");
    s_scan_ap_count = 0;
    s_is_scanning = true;

    // Disconnect STA if it's trying to connect — scan is blocked while connecting.
    // The HTTP request comes in via AP, so disconnecting STA is safe.
    s_scan_suppress_reconnect = true;
    esp_wifi_disconnect();
    vTaskDelay(pdMS_TO_TICKS(100)); // let disconnect event settle

    wifi_scan_config_t scan_config = {
        .ssid = 0,
        .bssid = 0,
        .channel = 0,
        .show_hidden = false,
    };

    esp_err_t err = esp_wifi_scan_start(&scan_config, false);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "esp_wifi_scan_start failed: %s", esp_err_to_name(err));
        s_is_scanning = false;
        s_scan_suppress_reconnect = false;
        if (s_has_ssid) esp_wifi_connect();
        return err;
    }

    // Poll for completion, max ~10 seconds
    int retries = 20;
    while (s_is_scanning && retries-- > 0) {
        vTaskDelay(pdMS_TO_TICKS(500));
    }

    if (s_is_scanning) {
        ESP_LOGE(TAG, "WiFi scan timeout");
        esp_wifi_scan_stop();
        s_is_scanning = false;
        // resume STA reconnects, otherwise the device never reconnects to its
        // WiFi until the next reboot
        s_scan_suppress_reconnect = false;
        if (s_has_ssid) esp_wifi_connect();
        return ESP_ERR_TIMEOUT;
    }

    // Copy results to caller buffer
    uint16_t n = s_scan_ap_count;
    if (n > WIFI_SCAN_MAX_APS) n = WIFI_SCAN_MAX_APS;
    memset(ap_records, 0, n * sizeof(wifi_ap_record_simple_t));
    for (uint16_t i = 0; i < n; i++) {
        memcpy(ap_records[i].ssid, s_scan_ap_info[i].ssid, sizeof(ap_records[i].ssid));
        ap_records[i].ssid[sizeof(ap_records[i].ssid) - 1] = '\0';
        ap_records[i].rssi = s_scan_ap_info[i].rssi;
        ap_records[i].authmode = s_scan_ap_info[i].authmode;
    }
    *ap_count = n;

    // Resume STA connection attempts
    s_scan_suppress_reconnect = false;
    if (s_has_ssid) {
        esp_wifi_connect();
    }

    return ESP_OK;
}

EventBits_t wifi_connect(void)
{
    if (!s_wifi_event_group) {
        return 0;
    }
    return xEventGroupWaitBits(s_wifi_event_group, WIFI_CONNECTED_BIT | WIFI_FAIL_BIT, pdFALSE, pdFALSE, portMAX_DELAY);
}

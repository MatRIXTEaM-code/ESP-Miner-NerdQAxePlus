#include "http_cors.h"
#include <string.h>
#include <strings.h>
#include <arpa/inet.h>
#include "esp_http_server.h"
#include "esp_log.h"
#include "global_state.h"

static const char *CORS_TAG = "http_cors";

// Returns true if the IPv4 address (in network byte order) is in RFC1918 private ranges
static bool ip_in_private_range(uint32_t address_be)
{
    uint32_t ip = ntohl(address_be); // convert to host byte order for compare

    // 10.0.0.0 - 10.255.255.255
    if (ip >= 0x0A000000 && ip <= 0x0AFFFFFF)
        return true;

    // 172.16.0.0 - 172.31.255.255
    if (ip >= 0xAC100000 && ip <= 0xAC1FFFFF)
        return true;

    // 192.168.0.0 - 192.168.255.255
    if (ip >= 0xC0A80000 && ip <= 0xC0A8FFFF)
        return true;

    return false;
}

// Parse dotted IPv4 string (no port) to network-byte-order uint32_t
static uint32_t get_origin_ip(const char *host_without_port)
{
    uint32_t origin_ip_addr = inet_addr(host_without_port); // network byte order
    if (origin_ip_addr == INADDR_NONE) {
        ESP_LOGW(CORS_TAG, "Invalid IP address: %s", host_without_port);
    } else {
        ESP_LOGI(CORS_TAG, "Extracted IP address %lu", origin_ip_addr);
    }
    return origin_ip_addr;
}

// Extract host from Origin header of form "http://host[:port]/..."
// inplace operation
static const char *extract_origin_host(char *origin)
{
    if (!origin)
        return NULL;

    const char *http_prefix = "http://";
    size_t http_len = strlen(http_prefix);

    // Only accept http:// (device does not serve https)
    if (strncmp(origin, http_prefix, http_len) != 0) {
        return NULL;
    }

    // Move past "http://"
    char *host = origin + http_len;

    // Cut at first slash to drop any path
    char *slash = strchr(host, '/');
    if (slash)
        *slash = '\0';

    // Cut optional :port (IPv4 / hostname form)
    char *colon = strchr(host, ':');
    if (colon)
        *colon = '\0';

    return host; // host is now [hostname OR IPv4 literal] without port/path
}

// Check "localhost"
static bool is_localhost(const char *host_wo_port)
{
    if (!host_wo_port)
        return false;
    return strcmp(host_wo_port, "localhost") == 0;
}

// Check "*.local"
static bool is_local(const char *host_wo_port)
{
    if (!host_wo_port)
        return false;

    const char *suffix = ".local";
    size_t len = strlen(host_wo_port);
    size_t suf_len = strlen(suffix);

    if (len < suf_len)
        return false;

    return strcmp(host_wo_port + len - suf_len, suffix) == 0;
}

// DNS-rebinding guard: a hostile web page can point its own domain at the miner's private address.
// The browser then sends "Host: thatdomain.com". Only accept an IP literal, the miner's own name,
// single-label names, localhost and the usual local-network suffixes. A public domain always has
// a dot and a public suffix, so it is refused.
static bool host_header_ok(httpd_req_t *req)
{
    char h[128];
    esp_err_t e = httpd_req_get_hdr_value_str(req, "Host", h, sizeof(h));
    if (e == ESP_ERR_NOT_FOUND) { return true; }   // HTTP/1.0 client without a Host header
    if (e != ESP_OK) { return false; }

    if (h[0] == '[') { return true; }              // IPv6 literal
    char *colon = strchr(h, ':');
    if (colon) { *colon = '\0'; }
    size_t n = strlen(h);
    while (n > 0 && h[n - 1] == '.') { h[--n] = '\0'; }   // trailing dot of a fully-qualified name
    if (n == 0) { return false; }

    // lower-case copy for suffix tests
    for (size_t i = 0; i < n; i++) { if (h[i] >= 'A' && h[i] <= 'Z') { h[i] = (char) (h[i] + 32); } }

    if (inet_addr(h) != INADDR_NONE) { return true; }                    // IPv4 literal
    if (strchr(h, '.') == NULL) { return true; }                         // single label: miner, localhost, nas
    const char *hostname = SYSTEM_MODULE.getHostname();
    if (hostname && strcasecmp(h, hostname) == 0) { return true; }
    static const char *const suffixes[] = {".local", ".lan", ".home", ".home.arpa", ".internal", ".localdomain"};
    for (const char *suf : suffixes) {
        size_t sl = strlen(suf);
        if (n > sl && strcmp(h + n - sl, suf) == 0) { return true; }
    }
    return false;
}

esp_err_t is_network_allowed(httpd_req_t *req)
{
    // AP mode: always allow
    if (SYSTEM_MODULE.getAPState()) {
        ESP_LOGI(CORS_TAG, "Device in AP mode. Allowing CORS.");
        return ESP_OK;
    }

    if (!host_header_ok(req)) {
        ESP_LOGE(CORS_TAG, "denied: Host header is not a local name (possible DNS rebinding)");
        return ESP_FAIL;
    }

    // Determine client's IPv4 address
    int sockfd = httpd_req_to_sockfd(req);
    struct sockaddr_in6 addr;   // esp_http_server uses IPv6 addressing
    socklen_t addr_size = sizeof(addr);

    if (getpeername(sockfd, (struct sockaddr *) &addr, &addr_size) < 0) {
        ESP_LOGE(CORS_TAG, "Error getting client IP");
        return ESP_FAIL;
    }

    // The httpd socket is dual-stack. Only an IPv4-mapped address (::ffff:a.b.c.d) carries an
    // IPv4 address in its last 32 bits; for real IPv6 clients those bits are arbitrary and
    // must NOT be read as an IPv4 address (a global IPv6 address could look like 192.168.x.x).
    // Real IPv6 clients are accepted only if link-local (fe80::/10) or unique-local (fc00::/7).
    const uint8_t *a8 = addr.sin6_addr.s6_addr;
    bool v4_mapped = true;
    for (int i = 0; i < 10; i++) {
        if (a8[i] != 0) v4_mapped = false;
    }
    if (a8[10] != 0xff || a8[11] != 0xff) v4_mapped = false;

    uint32_t request_ip_addr = v4_mapped ? addr.sin6_addr.un.u32_addr[3] : 0;
    bool client_private = v4_mapped ? ip_in_private_range(request_ip_addr)
                                    : (((a8[0] == 0xfe) && ((a8[1] & 0xc0) == 0x80)) || ((a8[0] & 0xfe) == 0xfc));

    char ipstr[INET6_ADDRSTRLEN];
    inet_ntop(AF_INET, &request_ip_addr, ipstr, sizeof(ipstr));
    ESP_LOGI(CORS_TAG, "Client IP: %s", ipstr);

    // Try to read Origin header (browser sends this on CORS requests)
    char origin[128];
    bool origin_private;

    if (httpd_req_get_hdr_value_str(req, "Origin", origin, sizeof(origin)) == ESP_OK) {
        ESP_LOGI(CORS_TAG, "Origin header: %s", origin);

        const char *host = extract_origin_host(origin);
        if (!host) {
            ESP_LOGW(CORS_TAG, "Couldn't extract origin host from: %s", origin);
            return ESP_FAIL;
        }
        ESP_LOGI(CORS_TAG, "Extracted origin host: %s", host);

        // Check against device hostname (match exact, no port)
        const char *hostname = SYSTEM_MODULE.getHostname();
        if (strcmp(host, hostname) == 0) {
            ESP_LOGI(CORS_TAG, "allowed: origin matches hostname");
            return ESP_OK;
        }

        // Allow localhost / *.local cases
        if (is_localhost(host) || is_local(host)) {
            ESP_LOGI(CORS_TAG, "allowed: localhost or .local origin");
            return ESP_OK;
        }

        // Else, interpret host as IPv4 literal (must succeed to continue)
        origin_private = ip_in_private_range(get_origin_ip(host));

    } else {
        // No Origin header → treat the client IP as origin
        ESP_LOGI(CORS_TAG, "No Origin header found, assuming direct same-client access.");
        origin_private = client_private;
    }

    // Final rule: both request IP and origin IP must be private RFC1918
    if (origin_private && client_private) {
        ESP_LOGI(CORS_TAG, "allowed: both IPs private");
        return ESP_OK;
    }

    ESP_LOGE(CORS_TAG, "denied: not in private range / mismatch");
    return ESP_FAIL;
}

esp_err_t set_cors_headers(httpd_req_t *req)
{
    // Echo back the caller's own Origin instead of a wildcard. The request has
    // already passed is_network_allowed(), so this only says "yes" to that same
    // private-network origin. No Origin header means a same-origin or non-browser
    // call, which needs no CORS header at all. The server handles one request at a
    // time and the header is sent before this handler returns, so a static buffer
    // is safe (httpd keeps the pointer, it does not copy it).
    static char s_origin[96];
    s_origin[0] = 0;
    if (httpd_req_get_hdr_value_str(req, "Origin", s_origin, sizeof(s_origin)) == ESP_OK) {
        bool ok = (strncmp(s_origin, "http://", 7) == 0 || strncmp(s_origin, "https://", 8) == 0);
        for (const char *c = s_origin; ok && *c; c++) {
            bool good = (*c >= '0' && *c <= '9') || (*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') ||
                        *c == '.' || *c == ':' || *c == '/' || *c == '-' || *c == '[' || *c == ']' || *c == '_';
            if (!good) ok = false;
        }
        if (ok && httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", s_origin) != ESP_OK) return ESP_FAIL;
    }
    return (httpd_resp_set_hdr(req, "Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS") == ESP_OK &&
            httpd_resp_set_hdr(req, "Access-Control-Allow-Headers", "Content-Type, Authorization, X-TOTP, X-OTP-Session") == ESP_OK &&
            httpd_resp_set_hdr(req, "Access-Control-Expose-Headers", "X-ESP-App-ELF-SHA256") == ESP_OK)
               ? ESP_OK
               : ESP_FAIL;
}

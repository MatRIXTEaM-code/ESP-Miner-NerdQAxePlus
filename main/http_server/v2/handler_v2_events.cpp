#include "handler_v2_events.h"

#include <stdlib.h>
#include "esp_heap_caps.h"

#include "events.h"
#include "daily_log.h"
#include "change_journal.h"
#include <string.h>
#include "global_state.h"
#include "http_cors.h"
#include "http_utils.h"

esp_err_t GET_V2_events(httpd_req_t *req)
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

    const size_t cap = 12288;
    char *buf = (char *) heap_caps_malloc(cap, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!buf) {
        httpd_resp_send_500(req);
        return ESP_FAIL;
    }
    size_t n = events_to_json(buf, cap);
    esp_err_t r = httpd_resp_send(req, buf, n ? (ssize_t) n : 2);
    free(buf);
    return r;
}

esp_err_t GET_V2_daily(httpd_req_t *req)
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

    const size_t cap = 32768;
    char *buf = (char *) heap_caps_malloc(cap, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!buf) {
        httpd_resp_send_500(req);
        return ESP_FAIL;
    }
    size_t n;
    char q[16];
    if (httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK && strstr(q, "j=1")) { n = journal_to_json(buf, cap); }   // /api/v2/daily?j=1: the change journal
    else { n = daily_log_to_json(buf, cap); }
    esp_err_t r = httpd_resp_send(req, buf, n ? (ssize_t) n : 2);
    free(buf);
    return r;
}

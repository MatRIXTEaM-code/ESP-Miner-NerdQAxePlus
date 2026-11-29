#pragma once
#include "esp_http_server.h"
esp_err_t GET_V2_events(httpd_req_t *req);
esp_err_t GET_V2_daily(httpd_req_t *req);

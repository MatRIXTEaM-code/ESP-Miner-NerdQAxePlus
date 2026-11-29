#pragma once
#include "esp_http_server.h"

// POST /api/v2/power  {"action":"pause"} or {"action":"resume"}  (OTP protected)
esp_err_t POST_V2_power(httpd_req_t *req);

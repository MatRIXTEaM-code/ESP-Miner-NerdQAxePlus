#pragma once

#include "esp_http_server.h"

// Prometheus text exposition (GET /metrics)
esp_err_t GET_V2_metrics(httpd_req_t *req);

#pragma once

#include "esp_http_server.h"

esp_err_t GET_snapshots(httpd_req_t *req);
esp_err_t PUT_snapshots(httpd_req_t *req);
esp_err_t POST_notify(httpd_req_t *req);

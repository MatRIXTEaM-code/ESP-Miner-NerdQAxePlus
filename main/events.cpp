#include "events.h"

#include <stdio.h>
#include <string.h>
#include <time.h>
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "nvs.h"

static const char *TAG = "events";

#define EV_MAX 30
#define EV_TEXT 120

struct ev_t {
    uint32_t epoch;     // 0 = clock not synced yet
    uint32_t uptime_s;
    char type[10];
    char text[EV_TEXT];
};

static ev_t s_ev[EV_MAX];
static uint32_t s_count = 0;   // entries in use (<= EV_MAX), stored oldest first
static bool s_loaded = false;
static StaticSemaphore_t s_mtxBuf;
static SemaphoreHandle_t s_mtx = NULL;

static void lock()
{
    if (!s_mtx) {
        // first call happens early from a single task; later calls reuse it
        s_mtx = xSemaphoreCreateMutexStatic(&s_mtxBuf);
    }
    xSemaphoreTake(s_mtx, portMAX_DELAY);
}

static void unlock() { xSemaphoreGive(s_mtx); }

static void load()
{
    if (s_loaded) return;
    s_loaded = true;
    nvs_handle_t h;
    if (nvs_open("evlog", NVS_READONLY, &h) != ESP_OK) return;
    size_t len = sizeof(s_ev);
    uint8_t n = 0;
    if (nvs_get_u8(h, "n", &n) == ESP_OK && n <= EV_MAX && nvs_get_blob(h, "d", s_ev, &len) == ESP_OK && len == sizeof(s_ev)) {
        s_count = n;
    }
    nvs_close(h);
}

static void save()
{
    nvs_handle_t h;
    if (nvs_open("evlog", NVS_READWRITE, &h) != ESP_OK) return;
    nvs_set_blob(h, "d", s_ev, sizeof(s_ev));
    nvs_set_u8(h, "n", (uint8_t) s_count);
    nvs_commit(h);
    nvs_close(h);
}

void events_add(const char *type, const char *text)
{
    lock();
    load();
    if (s_count == EV_MAX) {
        memmove(&s_ev[0], &s_ev[1], sizeof(ev_t) * (EV_MAX - 1));
        s_count--;
    }
    ev_t *e = &s_ev[s_count++];
    memset(e, 0, sizeof(*e));
    time_t now = time(NULL);
    e->epoch = now > 1700000000 ? (uint32_t) now : 0;
    e->uptime_s = (uint32_t) (esp_timer_get_time() / 1000000);
    strlcpy(e->type, type, sizeof(e->type));
    strlcpy(e->text, text, sizeof(e->text));
    save();
    unlock();
    ESP_LOGI(TAG, "%s: %s", type, text);
}

static size_t esc(char *out, size_t cap, const char *in)
{
    size_t n = 0;
    for (; *in && n + 2 < cap; in++) {
        unsigned char c = (unsigned char) *in;
        if (c == '"' || c == '\\') { out[n++] = '\\'; out[n++] = (char) c; }
        else if (c >= 32) { out[n++] = (char) c; }
    }
    out[n] = 0;
    return n;
}

size_t events_to_json(char *buf, size_t cap)
{
    if (cap < 4) return 0;
    lock();
    load();
    size_t len = 0;
    buf[len++] = '[';
    for (uint32_t i = 0; i < s_count; i++) {
        char t[EV_TEXT * 2];
        esc(t, sizeof(t), s_ev[i].text);
        int w = snprintf(buf + len, cap - len, "%s{\"epoch\":%lu,\"uptime\":%lu,\"type\":\"%s\",\"text\":\"%s\"}",
                         i ? "," : "", (unsigned long) s_ev[i].epoch, (unsigned long) s_ev[i].uptime_s, s_ev[i].type, t);
        if (w < 0 || (size_t) w >= cap - len - 2) break;
        len += w;
    }
    buf[len++] = ']';
    buf[len] = 0;
    unlock();
    return len;
}

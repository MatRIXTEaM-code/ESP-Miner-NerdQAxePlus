#include "events.h"

#include <stdio.h>
#include <string.h>
#include <time.h>
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "nvs.h"
#include "nvs_flash.h"
#include "esp_heap_caps.h"

static const char *TAG = "events";

#define EV_MAX 16
#define EV_TEXT 64

struct ev_t {
    uint32_t epoch;     // 0 = clock not synced yet
    uint32_t uptime_s;
    char type[8];
    char text[EV_TEXT];
};

static ev_t s_ev[EV_MAX];
static uint32_t s_count = 0;   // entries in use (<= EV_MAX), stored oldest first
static bool s_loaded = false;
static StaticSemaphore_t s_mtxBuf;
static SemaphoreHandle_t s_mtx = NULL;
static TaskHandle_t s_flushTask = NULL;   // internal-stack task: the only place that writes flash

static void lock() { xSemaphoreTake(s_mtx, portMAX_DELAY); }
static void unlock() { xSemaphoreGive(s_mtx); }

static void load()
{
    nvs_handle_t h;
    if (nvs_open("evlog", NVS_READONLY, &h) != ESP_OK) return;
    size_t len = sizeof(s_ev);
    uint8_t n = 0;
    if (nvs_get_u8(h, "n", &n) == ESP_OK && n <= EV_MAX && nvs_get_blob(h, "d", s_ev, &len) == ESP_OK && len == sizeof(s_ev)) {
        s_count = n;
    }
    nvs_close(h);
}

// Runs in a normal (internal-stack) task. Tasks with PSRAM stacks must never
// touch flash, so events_add() only edits RAM and wakes this task.
static void flush_task(void *)
{
    while (true) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        vTaskDelay(pdMS_TO_TICKS(3000));   // coalesce bursts
        ulTaskNotifyTake(pdTRUE, 0);

        // never let the log crowd the shared settings storage: only write while plenty is free
        nvs_stats_t st = {};
        if (nvs_get_stats(NULL, &st) != ESP_OK || st.free_entries < 250) {
            ESP_LOGW(TAG, "settings storage nearly full (%u free), event log kept in RAM only", (unsigned) st.free_entries);
            continue;
        }

        ev_t *copy = (ev_t *) heap_caps_malloc(sizeof(s_ev), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
        if (!copy) continue;
        lock();
        memcpy(copy, s_ev, sizeof(s_ev));
        uint8_t n = (uint8_t) s_count;
        unlock();

        nvs_handle_t h;
        if (nvs_open("evlog", NVS_READWRITE, &h) == ESP_OK) {
            nvs_set_blob(h, "d", copy, sizeof(s_ev));
            nvs_set_u8(h, "n", n);
            nvs_commit(h);
            nvs_close(h);
        }
        free(copy);
    }
}

// Call once from app_main (normal stack) before other tasks start.
void events_init()
{
    if (s_mtx) return;
    s_mtx = xSemaphoreCreateMutexStatic(&s_mtxBuf);
    load();
    s_loaded = true;
    xTaskCreate(flush_task, "ev_flush", 3072, NULL, 1, &s_flushTask);
}

void events_add(const char *type, const char *text)
{
    if (!s_loaded) return;
    lock();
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
    unlock();
    if (s_flushTask) xTaskNotifyGive(s_flushTask);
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
    if (!s_loaded) { buf[0] = '['; buf[1] = ']'; buf[2] = 0; return 2; }
    lock();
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

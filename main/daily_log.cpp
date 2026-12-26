#include "daily_log.h"

#include <stdio.h>
#include <string.h>
#include <time.h>
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "nvs.h"
#include "nvs_flash.h"
#include "esp_timer.h"

static const char *TAG = "daily_log";

#define DL_MAX 90

struct dl_t {
    uint32_t key;      // local day: (year-1900)*1000 + day of year
    uint32_t shares;
    uint16_t hr;       // average hashrate, GH/s
    uint16_t jth100;   // efficiency, J/TH x 100
    uint16_t w10;      // average power, W x 10
    int16_t  t10;      // hottest ASIC temperature, C x 10
    uint16_t wh;       // energy, Wh
    uint16_t n;        // minutes sampled
    uint16_t ce10;     // average of the worst chip's hardware-error share, % x 10 (0xFFFF = not recorded)
};
// Layout stored by firmware before the chip-error field existed; read once and converted, never written.
struct dl_v1_t {
    uint32_t key; uint32_t shares; uint16_t hr; uint16_t jth100; uint16_t w10; int16_t t10; uint16_t wh; uint16_t n;
};
#define DL_NOCE 0xFFFF

static dl_t s_ring[DL_MAX];
static uint32_t s_count = 0;
static bool s_ready = false;
static StaticSemaphore_t s_mtxBuf;
static SemaphoreHandle_t s_mtx = NULL;
static TaskHandle_t s_flushTask = NULL;
static volatile bool s_ringDirty = false;       // a finished day waits to be written
static volatile int s_persist = 0;               // 0 unknown, 1 last write worked, -1 skipped (storage nearly full) or failed
static uint32_t s_nvsFree = 0, s_nvsTotal = 0;
static int64_t s_lastPartialUs = 0;
#define DL_PARTIAL_EVERY_US (3LL * 3600 * 1000000)

// today's running totals, written to flash every few hours so a restart loses hours, not the whole day
struct dl_partial_t {
    uint32_t key, n, nCe; uint64_t shares;
    double sumW, sumGh, wh, thh, tMax, sumCe;
};
static dl_partial_t s_saved = {};
static bool s_haveSaved = false;

// today's accumulators
static uint32_t s_curKey = 0;
static double s_sumW = 0, s_sumGh = 0, s_wh = 0, s_thh = 0, s_tMax = 0, s_sumCe = 0;
static uint32_t s_nCe = 0;
static uint32_t s_n = 0;
static uint64_t s_shares = 0, s_lastShares = 0;
static bool s_haveLast = false;

// per-chip error share and Wi-Fi quality per day, in its own blob so the main log layout stays as it was
#define DX_CHIPS 8
struct dx_t {
    uint32_t key;
    int8_t   rssiMin;          // weakest Wi-Fi signal of the day, dBm (0 = not recorded)
    uint8_t  recon;            // Wi-Fi drops that day (255 = 255 or more)
    uint8_t  nch;              // chips recorded
    uint8_t  ce[DX_CHIPS];     // average hardware-error share per chip, % x 10, capped at 25.5 %
};
static dx_t s_dx[DL_MAX];
static uint32_t s_dxCount = 0;
static volatile bool s_dxDirty = false;
static double s_xSum[DX_CHIPS] = {0};
static uint32_t s_xN[DX_CHIPS] = {0};
static int s_xRssi = 0;                 // weakest signal today (0 = none yet)
static uint32_t s_xRecon = 0, s_lastDisc = 0;
static bool s_haveDisc = false;
static uint8_t s_xNch = 0;

static void lock() { xSemaphoreTake(s_mtx, portMAX_DELAY); }
static void unlock() { xSemaphoreGive(s_mtx); }

static void reset_today(uint32_t key)
{
    s_curKey = key;
    s_sumW = s_sumGh = s_wh = s_thh = s_tMax = s_sumCe = 0;
    s_nCe = 0;
    s_n = 0;
    s_shares = 0;
    for (int i = 0; i < DX_CHIPS; i++) { s_xSum[i] = 0; s_xN[i] = 0; }
    s_xRssi = 0; s_xRecon = 0; s_xNch = 0;
}

static bool make_dx(dx_t *e)
{
    if (s_xNch == 0 && s_xRssi == 0) { return false; }
    memset(e, 0, sizeof(*e));
    e->key = s_curKey;
    e->rssiMin = (int8_t) s_xRssi;
    e->recon = s_xRecon > 255 ? 255 : (uint8_t) s_xRecon;
    e->nch = s_xNch;
    for (int i = 0; i < DX_CHIPS && i < s_xNch; i++) {
        double v = s_xN[i] >= 5 ? s_xSum[i] / s_xN[i] * 10.0 : 255.0;   // 255 = not recorded
        e->ce[i] = v > 254.0 ? 254 : (uint8_t) (v + 0.5);
        if (s_xN[i] < 5) { e->ce[i] = 255; }
    }
    return true;
}

static bool make_entry(dl_t *e)
{
    if (s_n < 5) { return false; }   // too little data to be a day
    memset(e, 0, sizeof(*e));
    e->key = s_curKey;
    e->shares = (uint32_t) s_shares;
    double hr = s_sumGh / s_n;
    e->hr = hr > 65000 ? 65000 : (uint16_t) (hr + 0.5);
    double jth = s_thh > 0 ? s_wh / s_thh : 0;
    e->jth100 = jth > 600 ? 60000 : (uint16_t) (jth * 100 + 0.5);
    e->w10 = (uint16_t) (s_sumW / s_n * 10 + 0.5);
    e->t10 = (int16_t) (s_tMax * 10);
    e->wh = s_wh > 65000 ? 65000 : (uint16_t) (s_wh + 0.5);
    e->n = s_n > 65000 ? 65000 : (uint16_t) s_n;
    if (s_nCe >= 5) { double ce = s_sumCe / s_nCe * 10.0; e->ce10 = ce > 1000.0 ? 1000 : (uint16_t) (ce + 0.5); }
    else { e->ce10 = DL_NOCE; }
    return true;
}

static void flush_task(void *)
{
    while (true) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        nvs_stats_t st = {};
        if (nvs_get_stats(NULL, &st) != ESP_OK) { s_persist = -1; continue; }
        s_nvsFree = (uint32_t) st.free_entries; s_nvsTotal = (uint32_t) st.total_entries;
        if (st.free_entries < 250) {
            ESP_LOGW(TAG, "settings storage nearly full (%u free), daily log kept in RAM only", (unsigned) st.free_entries);
            s_persist = -1;
            continue;
        }
        dl_t *copy = (dl_t *) heap_caps_malloc(sizeof(s_ring), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
        if (!copy) { continue; }
        dl_partial_t part;
        dx_t *dcopy = (dx_t *) heap_caps_malloc(sizeof(s_dx), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
        if (!dcopy) { free(copy); continue; }
        uint8_t dxn = 0;
        bool dxdirty = false;
        lock();
        memcpy(dcopy, s_dx, sizeof(s_dx));
        dxn = (uint8_t) s_dxCount;
        dxdirty = s_dxDirty;
        s_dxDirty = false;
        memcpy(copy, s_ring, sizeof(s_ring));
        uint8_t n = (uint8_t) s_count;
        bool dirty = s_ringDirty;
        s_ringDirty = false;
        part.key = s_curKey; part.n = s_n; part.nCe = s_nCe; part.shares = s_shares;
        part.sumW = s_sumW; part.sumGh = s_sumGh; part.wh = s_wh; part.thh = s_thh; part.tMax = s_tMax; part.sumCe = s_sumCe;
        unlock();
        bool ok = true;
        nvs_handle_t h;
        if (nvs_open("dlog", NVS_READWRITE, &h) == ESP_OK) {
            if (dirty) {
                ok = nvs_set_blob(h, "d", copy, sizeof(s_ring)) == ESP_OK && nvs_set_u8(h, "n", n) == ESP_OK;
            }
            if (ok && dxdirty) {
                ok = nvs_set_blob(h, "x", dcopy, sizeof(s_dx)) == ESP_OK && nvs_set_u8(h, "xn", dxn) == ESP_OK;
            }
            if (ok && part.key != 0) { ok = nvs_set_blob(h, "t", &part, sizeof(part)) == ESP_OK; }
            if (ok) { ok = nvs_commit(h) == ESP_OK; }
            nvs_close(h);
        } else { ok = false; }
        if (!ok) { s_ringDirty = s_ringDirty || dirty; s_dxDirty = s_dxDirty || dxdirty; }
        s_persist = ok ? 1 : -1;
        free(copy);
        free(dcopy);
    }
}

void daily_log_init()
{
    if (s_mtx) { return; }
    s_mtx = xSemaphoreCreateMutexStatic(&s_mtxBuf);
    nvs_handle_t h;
    if (nvs_open("dlog", NVS_READONLY, &h) == ESP_OK) {
        size_t len = sizeof(s_ring);
        uint8_t n = 0;
        if (nvs_get_u8(h, "n", &n) == ESP_OK && n <= DL_MAX && nvs_get_blob(h, "d", s_ring, &len) == ESP_OK && len == sizeof(s_ring)) {
            s_count = n;
        } else if (n <= DL_MAX) {
            // older firmware stored the log without the chip-error field: convert it so the history is kept
            len = sizeof(dl_v1_t) * DL_MAX;
            dl_v1_t *old = (dl_v1_t *) heap_caps_malloc(len, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
            if (old) {
                size_t got = len;
                memset(s_ring, 0, sizeof(s_ring));
                if (nvs_get_u8(h, "n", &n) == ESP_OK && nvs_get_blob(h, "d", old, &got) == ESP_OK && got == len) {
                    for (uint8_t i = 0; i < n; i++) {
                        dl_t &d = s_ring[i];
                        memset(&d, 0, sizeof(d));
                        d.key = old[i].key; d.shares = old[i].shares; d.hr = old[i].hr; d.jth100 = old[i].jth100;
                        d.w10 = old[i].w10; d.t10 = old[i].t10; d.wh = old[i].wh; d.n = old[i].n; d.ce10 = DL_NOCE;
                    }
                    s_count = n;
                    ESP_LOGI(TAG, "converted %u days of history to the new layout", (unsigned) n);
                }
                free(old);
            }
        }
        {
            uint8_t xn = 0;
            size_t xl = sizeof(s_dx);
            if (nvs_get_u8(h, "xn", &xn) == ESP_OK && xn <= DL_MAX && nvs_get_blob(h, "x", s_dx, &xl) == ESP_OK && xl == sizeof(s_dx)) {
                s_dxCount = xn;
            } else { memset(s_dx, 0, sizeof(s_dx)); s_dxCount = 0; }
        }
        size_t plen = sizeof(s_saved);
        if (nvs_get_blob(h, "t", &s_saved, &plen) == ESP_OK && plen == sizeof(s_saved) && s_saved.key != 0) { s_haveSaved = true; }
        nvs_close(h);
    }
    s_ready = true;
    xTaskCreate(flush_task, "dl_flush", 3072, NULL, 1, &s_flushTask);
}

void daily_log_tick(double watts, double ghs, double asicTempMax, double dtSeconds, uint64_t sharesAccepted, double worstChipErrPct)
{
    if (!s_ready) { return; }
    time_t now = time(NULL);
    if (now < 1700000000) { return; }   // clock not synced yet
    struct tm tmv;
    localtime_r(&now, &tmv);
    uint32_t key = (uint32_t) tmv.tm_year * 1000 + (uint32_t) tmv.tm_yday;

    lock();
    if (s_curKey == 0) {
        reset_today(key);
        if (s_haveSaved) {
            // the miner restarted: take back the totals saved before it (the same day continues, an older day is closed)
            s_haveSaved = false;
            s_curKey = s_saved.key; s_n = s_saved.n; s_nCe = s_saved.nCe; s_shares = s_saved.shares;
            s_sumW = s_saved.sumW; s_sumGh = s_saved.sumGh; s_wh = s_saved.wh; s_thh = s_saved.thh; s_tMax = s_saved.tMax; s_sumCe = s_saved.sumCe;
        }
    }
    if (key != s_curKey) {
        dl_t e;
        if (make_entry(&e)) {
            if (s_count == DL_MAX) { memmove(&s_ring[0], &s_ring[1], sizeof(dl_t) * (DL_MAX - 1)); s_count--; }
            s_ring[s_count++] = e;
            s_ringDirty = true;
            if (s_flushTask) { xTaskNotifyGive(s_flushTask); }
        }
        {
            dx_t x;
            if (make_dx(&x)) {
                if (s_dxCount == DL_MAX) { memmove(&s_dx[0], &s_dx[1], sizeof(dx_t) * (DL_MAX - 1)); s_dxCount--; }
                s_dx[s_dxCount++] = x;
                s_dxDirty = true;
                if (s_flushTask) { xTaskNotifyGive(s_flushTask); }
            }
        }
        reset_today(key);
    }
    {
        int64_t nowUs = esp_timer_get_time();
        if (s_lastPartialUs == 0) { s_lastPartialUs = nowUs; }
        else if (nowUs - s_lastPartialUs > DL_PARTIAL_EVERY_US && s_flushTask) { s_lastPartialUs = nowUs; xTaskNotifyGive(s_flushTask); }
    }
    if (watts > 0 && watts < 1000 && ghs > 0) {
        s_n++;
        s_sumW += watts;
        s_sumGh += ghs;
        s_wh += watts * dtSeconds / 3600.0;
        s_thh += (ghs / 1000.0) * dtSeconds / 3600.0;
        if (asicTempMax > s_tMax) { s_tMax = asicTempMax; }
        if (worstChipErrPct >= 0.0) { s_sumCe += worstChipErrPct; s_nCe++; }
    }
    if (!s_haveLast || sharesAccepted < s_lastShares) { s_lastShares = sharesAccepted; s_haveLast = true; }
    s_shares += sharesAccepted - s_lastShares;
    s_lastShares = sharesAccepted;
    unlock();
}

void daily_log_tick_ext(const double *chipErrPct, int nch, int rssi, uint32_t disconnects)
{
    if (!s_ready) { return; }
    time_t now = time(NULL);
    if (now < 1700000000) { return; }
    lock();
    if (s_curKey != 0) {
        if (nch > DX_CHIPS) { nch = DX_CHIPS; }
        if (chipErrPct && nch > 0) {
            if (nch > s_xNch) { s_xNch = (uint8_t) nch; }
            for (int i = 0; i < nch; i++) {
                if (chipErrPct[i] >= 0.0) { s_xSum[i] += chipErrPct[i]; s_xN[i]++; }
            }
        }
        if (rssi < 0 && rssi > -127 && (s_xRssi == 0 || rssi < s_xRssi)) { s_xRssi = rssi; }
        if (!s_haveDisc) { s_lastDisc = disconnects; s_haveDisc = true; }
        if (disconnects > s_lastDisc) { s_xRecon += disconnects - s_lastDisc; }
        s_lastDisc = disconnects;
    }
    unlock();
}

static const dx_t *find_dx(uint32_t key)
{
    for (uint32_t i = 0; i < s_dxCount; i++) { if (s_dx[i].key == key) { return &s_dx[i]; } }
    return NULL;
}

static int put_x(char *buf, size_t cap, size_t len, const dx_t *x)
{
    int w = snprintf(buf + len, cap - len, ",\"wr\":%d,\"rc\":%u,\"cc\":[", (int) x->rssiMin, (unsigned) x->recon);
    if (w < 0 || (size_t) w >= cap - len) { return -1; }
    int tot = w;
    for (int i = 0; i < x->nch && i < DX_CHIPS; i++) {
        if (x->ce[i] == 255) { w = snprintf(buf + len + tot, cap - len - tot, "%s-1", i ? "," : ""); }
        else { w = snprintf(buf + len + tot, cap - len - tot, "%s%.1f", i ? "," : "", x->ce[i] / 10.0); }
        if (w < 0 || (size_t) w >= cap - len - tot) { return -1; }
        tot += w;
    }
    w = snprintf(buf + len + tot, cap - len - tot, "]");
    if (w < 0 || (size_t) w >= cap - len - tot) { return -1; }
    return tot + w;
}

static int put(char *buf, size_t cap, size_t len, const dl_t &e, bool today)
{
    return snprintf(buf + len, cap - len, "%s{\"d\":%lu,\"hr\":%u,\"jth\":%.2f,\"w\":%.1f,\"t\":%.1f,\"wh\":%u,\"sh\":%lu,\"n\":%u,\"ce\":%.1f%s}",
                    len > 1 ? "," : "", (unsigned long) e.key, e.hr, e.jth100 / 100.0, e.w10 / 10.0, e.t10 / 10.0, e.wh,
                    (unsigned long) e.shares, e.n, e.ce10 == DL_NOCE ? -1.0 : e.ce10 / 10.0, today ? ",\"today\":true" : "");
}

size_t daily_log_to_json(char *buf, size_t cap)
{
    if (cap < 4) { return 0; }
    if (!s_ready) { buf[0] = '['; buf[1] = ']'; buf[2] = 0; return 2; }
    lock();
    size_t len = 0;
    buf[len++] = '[';
    for (uint32_t i = 0; i < s_count; i++) {
        int w = put(buf, cap - 2, len, s_ring[i], false);
        if (w < 0 || (size_t) w >= cap - len - 3) { break; }
        len += w;
        const dx_t *x = find_dx(s_ring[i].key);
        if (x) {
            // the entry ends with "}": step back over it, add the extra fields, close it again
            size_t keep = len - 1;
            int w2 = put_x(buf, cap - 2, keep, x);
            if (w2 > 0 && (size_t) w2 < cap - keep - 4) { len = keep + w2; buf[len++] = '}'; }
        }
    }
    dl_t cur;
    if (make_entry(&cur)) {
        int w = put(buf, cap - 2, len, cur, true);
        if (w > 0 && (size_t) w < cap - len - 3) {
            len += w;
            dx_t cx;
            if (make_dx(&cx)) {
                size_t keep = len - 1;
                int w2 = put_x(buf, cap - 2, keep, &cx);
                if (w2 > 0 && (size_t) w2 < cap - keep - 4) { len = keep + w2; buf[len++] = '}'; }
            }
        }
    }
    unlock();
    buf[len++] = ']';
    buf[len] = 0;
    return len;
}

void daily_log_storage(int *persist, uint32_t *nvsFree, uint32_t *nvsTotal)
{
    *persist = s_persist; *nvsFree = s_nvsFree; *nvsTotal = s_nvsTotal;
}

int daily_log_week(double *kwh, double *ghs, double *jth, double *tmax, uint64_t *shares, double *ce)
{
    if (!s_ready) { return 0; }
    double wh = 0, hr = 0, j = 0, tm = 0, c = 0;
    uint64_t sh = 0;
    int used = 0, nc = 0;
    lock();
    for (int i = (int) s_count - 1; i >= 0 && used < 7; i--) {
        const dl_t &e = s_ring[i];
        if (e.n < 30) { continue; }
        wh += e.wh; hr += e.hr; j += e.jth100 / 100.0; sh += e.shares;
        if (e.t10 / 10.0 > tm) { tm = e.t10 / 10.0; }
        if (e.ce10 != DL_NOCE) { c += e.ce10 / 10.0; nc++; }
        used++;
    }
    unlock();
    if (!used) { return 0; }
    *kwh = wh / 1000.0; *ghs = hr / used; *jth = j / used; *tmax = tm; *shares = sh; *ce = nc ? c / nc : -1.0;
    return used;
}

bool daily_log_maintenance(char *out, size_t cap)
{
    if (!s_ready || cap < 8) { return false; }
    static dl_t d[DL_MAX];   // static: the caller has a small stack, and only one task calls this
    uint32_t n = 0;
    lock();
    for (uint32_t i = 0; i < s_count; i++) { if (s_ring[i].n >= 30) { d[n++] = s_ring[i]; } }
    unlock();
    if (n < 12) { return false; }
    uint32_t r0 = n - 3, b1 = n - 8, b0 = n >= 17 ? n - 17 : 0;     // recent [r0,n), base [b0,b1)
    if (b1 - b0 < 5) { return false; }
    double rj = 0, rw = 0, rh = 0, rt = 0, bj = 0, bw = 0, bh = 0, bt = 0;
    for (uint32_t i = r0; i < n; i++) { rj += d[i].jth100; rw += d[i].w10; rh += d[i].hr; rt += d[i].t10; }
    for (uint32_t i = b0; i < b1; i++) { bj += d[i].jth100; bw += d[i].w10; bh += d[i].hr; bt += d[i].t10; }
    rj /= 3; rw /= 3; rh /= 3; rt /= 3;
    double bn = (double) (b1 - b0);
    bj /= bn; bw /= bn; bh /= bn; bt /= bn;
    if (bw <= 0 || bh <= 0 || bj <= 0) { return false; }
    bool sameW = rw / bw > 0.92 && rw / bw < 1.08, sameH = rh / bh > 0.92 && rh / bh < 1.08;
    double jthUp = (rj / bj - 1.0) * 100.0, tUp = (rt - bt) / 10.0;
    if (!sameW || !sameH || (jthUp < 4.0 && tUp < 4.0)) { return false; }
    if (jthUp >= 4.0) { snprintf(out, cap, "Over the last two weeks the miner became %.0f%% less efficient at similar settings. Dust or dry paste is likely: clean the heatsink and fans.", jthUp); }
    else { snprintf(out, cap, "Over the last two weeks the miner became %.0f C hotter at similar settings. Dust or dry paste is likely: clean the heatsink and fans.", tUp); }
    return true;
}

#include "change_journal.h"

#include <stdio.h>
#include <string.h>
#include <time.h>

#include "esp_log.h"
#include "esp_timer.h"
#include "nvs.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

#include "global_state.h"
#include "history.h"

static const char *TAG = "journal";

#define JR_MAX 24
#define JR_NONE 0xFFFF
#define JR_MERGE_S 900            // changes within 15 minutes are one change (a sweep)
#define JR_AFTER_S 3600

struct jr_t {
    uint32_t ts;                   // wall clock seconds, 0 if the clock was not set
    uint16_t oldF, oldV, newF, newV;
    uint8_t  src;
    uint8_t  flags;                // bit0 before recorded, bit1 after recorded
    uint16_t bJth100, bGhs, bCe10; // before: J/TH x 100, GH/s, worst chip error % x 10
    uint16_t aJth100, aGhs, aCe10; // one hour after
};

static jr_t s_jr[JR_MAX];
static uint8_t s_n = 0;
static SemaphoreHandle_t s_mtx = NULL;
static StaticSemaphore_t s_mtxBuf;
static int64_t s_pendingAtUs = 0;  // when the newest entry was changed; 0 = nothing waits for its "after" numbers

static void lock() { if (s_mtx) { xSemaphoreTake(s_mtx, portMAX_DELAY); } }
static void unlock() { if (s_mtx) { xSemaphoreGive(s_mtx); } }

static void save_locked()
{
    nvs_handle_t h;
    nvs_stats_t st = {};
    if (nvs_get_stats(NULL, &st) == ESP_OK && st.free_entries < 250) { return; }   // same guard as the daily log
    if (nvs_open("chgj", NVS_READWRITE, &h) != ESP_OK) { return; }
    if (nvs_set_blob(h, "j", s_jr, sizeof(s_jr)) == ESP_OK && nvs_set_u8(h, "n", s_n) == ESP_OK) { nvs_commit(h); }
    nvs_close(h);
}

void journal_init()
{
    if (s_mtx) { return; }
    s_mtx = xSemaphoreCreateMutexStatic(&s_mtxBuf);
    nvs_handle_t h;
    if (nvs_open("chgj", NVS_READONLY, &h) == ESP_OK) {
        uint8_t n = 0;
        size_t len = sizeof(s_jr);
        if (nvs_get_u8(h, "n", &n) == ESP_OK && n <= JR_MAX && nvs_get_blob(h, "j", s_jr, &len) == ESP_OK && len == sizeof(s_jr)) { s_n = n; }
        else { memset(s_jr, 0, sizeof(s_jr)); }
        nvs_close(h);
    }
}

static uint16_t jth100(double ghs, double w)
{
    if (ghs < 50.0 || w <= 0.0) { return JR_NONE; }
    double j = w / (ghs / 1000.0);
    return j > 600.0 ? JR_NONE : (uint16_t) (j * 100.0 + 0.5);
}
static uint16_t ghs16(double ghs) { return ghs <= 0.0 ? JR_NONE : (ghs > 65000.0 ? 65000 : (uint16_t) (ghs + 0.5)); }
static uint16_t ce10(double ce) { return ce < 0.0 ? JR_NONE : (ce > 1000.0 ? 1000 : (uint16_t) (ce * 10.0 + 0.5)); }

void journal_note(uint16_t oldF, uint16_t oldV, uint16_t newF, uint16_t newV, uint8_t src, double ghs, double watts, double worstCe)
{
    if (!s_mtx) { return; }
    time_t now = time(NULL);
    int64_t nowUs = esp_timer_get_time();
    lock();
    bool merge = s_n > 0 && s_pendingAtUs != 0 && nowUs - s_pendingAtUs < (int64_t) JR_MERGE_S * 1000000LL && s_jr[s_n - 1].src == src;
    if (merge) {
        jr_t &e = s_jr[s_n - 1];
        e.newF = newF; e.newV = newV;
        if (e.oldF == newF && e.oldV == newV) {          // back where it started: nothing to record
            s_n--;
            s_pendingAtUs = 0;
            save_locked();
            unlock();
            return;
        }
        e.flags &= (uint8_t) ~2;
        e.aJth100 = e.aGhs = e.aCe10 = JR_NONE;
    } else {
        if (s_n == JR_MAX) { memmove(&s_jr[0], &s_jr[1], sizeof(jr_t) * (JR_MAX - 1)); s_n--; }
        jr_t &e = s_jr[s_n++];
        memset(&e, 0, sizeof(e));
        e.ts = now > 1700000000 ? (uint32_t) now : 0;
        e.oldF = oldF; e.oldV = oldV; e.newF = newF; e.newV = newV; e.src = src;
        e.bJth100 = jth100(ghs, watts); e.bGhs = ghs16(ghs); e.bCe10 = ce10(worstCe);
        e.aJth100 = e.aGhs = e.aCe10 = JR_NONE;
        e.flags = 1;
    }
    s_pendingAtUs = nowUs;
    save_locked();
    unlock();
}

void journal_tick(double ghs, double watts, double worstCe)
{
    if (!s_mtx) { return; }
    int64_t nowUs = esp_timer_get_time();
    lock();
    if (s_pendingAtUs != 0 && s_n > 0 && nowUs - s_pendingAtUs >= (int64_t) JR_AFTER_S * 1000000LL && ghs > 0.0) {
        jr_t &e = s_jr[s_n - 1];
        e.aJth100 = jth100(ghs, watts); e.aGhs = ghs16(ghs); e.aCe10 = ce10(worstCe);
        e.flags |= 2;
        s_pendingAtUs = 0;
        save_locked();
    }
    unlock();
}

size_t journal_to_json(char *buf, size_t cap)
{
    if (cap < 4) { return 0; }
    size_t len = 0;
    buf[len++] = '[';
    lock();
    for (int i = (int) s_n - 1; i >= 0; i--) {     // newest first
        const jr_t &e = s_jr[i];
        char b[48] = "null", a[48] = "null";
        if (e.flags & 1) { snprintf(b, sizeof(b), "{\"j\":%.2f,\"h\":%d,\"c\":%.1f}", e.bJth100 == JR_NONE ? -1.0 : e.bJth100 / 100.0, e.bGhs == JR_NONE ? -1 : (int) e.bGhs, e.bCe10 == JR_NONE ? -1.0 : e.bCe10 / 10.0); }
        if (e.flags & 2) { snprintf(a, sizeof(a), "{\"j\":%.2f,\"h\":%d,\"c\":%.1f}", e.aJth100 == JR_NONE ? -1.0 : e.aJth100 / 100.0, e.aGhs == JR_NONE ? -1 : (int) e.aGhs, e.aCe10 == JR_NONE ? -1.0 : e.aCe10 / 10.0); }
        int w = snprintf(buf + len, cap - len, "%s{\"ts\":%lu,\"of\":%u,\"ov\":%u,\"nf\":%u,\"nv\":%u,\"src\":%u,\"before\":%s,\"after\":%s}",
                         len > 1 ? "," : "", (unsigned long) e.ts, e.oldF, e.oldV, e.newF, e.newV, e.src, b, a);
        if (w < 0 || (size_t) w >= cap - len - 2) { break; }
        len += w;
    }
    unlock();
    buf[len++] = ']';
    buf[len] = 0;
    return len;
}

// ---------------- revert guard ----------------
#define GUARD_WARMUP_S 300
#define GUARD_NEED_MIN 30
#define GUARD_WATCH_S  7200

static bool s_armed = false;
static uint16_t s_gPrevF = 0, s_gPrevV = 0, s_gNewF = 0, s_gNewV = 0;
static int64_t s_gSinceUs = 0;
static int s_gBad = 0;

void journal_guard_arm(uint16_t prevF, uint16_t prevV, uint16_t newF, uint16_t newV, double worstCeBefore)
{
    lock();
    if (s_armed) {
        // another change while watching: keep the first setting to go back to
        s_gNewF = newF; s_gNewV = newV;
        if (newF == s_gPrevF && newV == s_gPrevV) { s_armed = false; }
    } else {
        s_gPrevF = prevF; s_gPrevV = prevV; s_gNewF = newF; s_gNewV = newV;
        s_armed = true;
    }
    s_gSinceUs = esp_timer_get_time();
    s_gBad = 0;
    unlock();
    (void) worstCeBefore;
}

bool journal_guard_tick(double worstCe, double limitPct, uint16_t curF, uint16_t curV, uint16_t *toF, uint16_t *toV)
{
    bool fire = false;
    lock();
    if (s_armed) {
        int64_t el = (esp_timer_get_time() - s_gSinceUs) / 1000000LL;
        if (curF != s_gNewF || curV != s_gNewV) {
            s_armed = false;                 // someone changed it again by another route: stand down
        } else if (el >= GUARD_WATCH_S) {
            s_armed = false;                 // the change held: done
        } else if (el >= GUARD_WARMUP_S) {
            s_gBad = (worstCe >= 0.0 && worstCe > limitPct) ? s_gBad + 1 : 0;
            if (s_gBad >= GUARD_NEED_MIN && s_gPrevF > 0 && s_gPrevV > 0) {
                *toF = s_gPrevF; *toV = s_gPrevV;
                s_armed = false;             // only ever once
                fire = true;
            }
        }
    }
    unlock();
    if (fire) { ESP_LOGW(TAG, "guard: returning to %u MHz / %u mV", (unsigned) *toF, (unsigned) *toV); }
    return fire;
}

void journal_read_now(double *ghs10, double *watts, double *worstCe)
{
    *ghs10 = 0.0; *watts = 0.0; *worstCe = -1.0;
    if (POWER_MANAGEMENT_MODULE.isShutdown()) { return; }
    History *hist = SYSTEM_MODULE.getHistory();
    if (hist) { *ghs10 = hist->getCurrentHashrate10m(); }
    *watts = (double) POWER_MANAGEMENT_MODULE.getPower();
    Board *bd = SYSTEM_MODULE.getBoard();
    int nch = bd ? bd->getAsicCount() : 0;
    if (nch > 0 && nch <= 16) {
        for (int ci = 0; ci < nch; ci++) {
            double ok = HASHRATE_MONITOR.getChipHashrate(ci), bad = HASHRATE_MONITOR.getChipErrorRate(ci);
            if (ok + bad > 0.0) { double pc = bad / (ok + bad) * 100.0; if (pc > *worstCe) { *worstCe = pc; } }
        }
    }
}

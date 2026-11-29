#pragma once

#include <stdint.h>
#include <stddef.h>
#include "esp_system.h"
#include "ArduinoJson.h"

// Read-only runtime diagnostics for hunting long-uptime bugs. Nothing here
// changes mining, voltage, frequency or fan behaviour.

#define DIAG_RESET_HISTORY 8

// why the firmware restarted itself (0 = not tagged, e.g. crash, brownout, power loss)
#define DIAG_CAUSE_NONE     0
#define DIAG_CAUSE_USER     1   // restart button / API
#define DIAG_CAUSE_STALL    2   // stall watchdog: no share responses
#define DIAG_CAUSE_UPDATE   3   // firmware or web update
#define DIAG_CAUSE_SCHEDULE 4   // mining window started

struct DiagResetEntry {
    uint8_t reason;          // esp_reset_reason_t
    uint8_t cause;           // DIAG_CAUSE_*
    uint32_t uptime_s;       // how long the previous run lasted (last 10 s tick)
};

// Pure ring-buffer helper (host-testable): keeps the newest `cap` entries.
struct DiagResetHistory {
    DiagResetEntry entries[DIAG_RESET_HISTORY];
    uint8_t count;
    void clear() { count = 0; }
    void push(uint8_t reason, uint32_t uptime_s, uint8_t cause = 0);
};

// remember why we are about to restart; shown in the reset history after the next boot
void diag_note_restart(uint8_t cause);

// call once early at boot, after the reset reason is known
void diag_boot(esp_reset_reason_t reason);

// cause tag of the restart that led to this boot (DIAG_CAUSE_*), 0 if none/unknown
uint8_t diag_last_restart_cause();

// start the 10 s housekeeping task (persists uptime across soft resets,
// tracks the peak number of open web-server sockets)
void diag_start();

// counters bumped by the web server
void diag_count_http_file_error();

// fills "diag" object for the system API
void diag_to_json(JsonObject obj);

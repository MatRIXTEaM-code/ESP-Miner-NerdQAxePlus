#pragma once
#include <stddef.h>

// Persistent ring buffer of notable events (boots, best shares, alerts).
// Survives reboots (NVS blob), newest entries kept.
// Call once from app_main before other tasks start (loads the log, starts the flash-writer task).
void events_init();
void events_add(const char *type, const char *text);
// Writes a JSON array (oldest first) into buf; returns bytes written (0 on failure).
size_t events_to_json(char *buf, size_t cap);

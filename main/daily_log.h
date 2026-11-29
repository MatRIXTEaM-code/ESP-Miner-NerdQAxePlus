#pragma once
#include <stddef.h>
#include <stdint.h>

// Long-term daily summary: one line per local day (up to 90 days) with average
// hashrate, efficiency, power, hottest ASIC temperature, energy and shares.
// Persisted at midnight by a normal-stack task; never writes flash from other tasks.
void daily_log_init();   // from app_main (normal stack), before other tasks
void daily_log_tick(double watts, double ghs, double asicTempMax, double dtSeconds, uint64_t sharesAccepted);
size_t daily_log_to_json(char *buf, size_t cap);

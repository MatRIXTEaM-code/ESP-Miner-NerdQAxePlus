#pragma once
#include <stddef.h>
#include <stdint.h>

// Long-term daily summary: one line per local day (up to 90 days) with average
// hashrate, efficiency, power, hottest ASIC temperature, energy and shares.
// Persisted at midnight by a normal-stack task; never writes flash from other tasks.
void daily_log_init();   // from app_main (normal stack), before other tasks
// worstChipErrPct: hardware-error share (%) of the worst ASIC chip right now, or -1 when unknown.
void daily_log_tick(double watts, double ghs, double asicTempMax, double dtSeconds, uint64_t sharesAccepted, double worstChipErrPct);
size_t daily_log_to_json(char *buf, size_t cap);
// True when, at similar power and hashrate, the last 3 full days are clearly less efficient or hotter than
// the 9 days before the previous week (dust or dry paste). Fills a one-line message.
bool daily_log_maintenance(char *out, size_t cap);

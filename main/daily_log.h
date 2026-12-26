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
// Summary of the last up-to-7 recorded days (days with at least 30 minutes of data). Returns the number of days used (0 = none).
// kwh = energy, ghs = average hashrate, jth = average efficiency, tmax = hottest ASIC, ce = average worst-chip error % (-1 = unknown).
int daily_log_week(double *kwh, double *ghs, double *jth, double *tmax, uint64_t *shares, double *ce);
// State of the flash storage the log uses: persist 1 = last save worked, -1 = skipped or failed (storage nearly full), 0 = not yet tried.
// nvsFree / nvsTotal = free and total entries of the settings storage at the last save attempt (0 until then).
void daily_log_storage(int *persist, uint32_t *nvsFree, uint32_t *nvsTotal);

// once a minute: per-chip hardware-error share (% of each chip's work, -1 = unknown), Wi-Fi signal (dBm) and the Wi-Fi drop counter
void daily_log_tick_ext(const double *chipErrPct, int nch, int rssi, uint32_t disconnects);

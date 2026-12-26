#pragma once
#include <stddef.h>
#include <stdint.h>

// Journal of frequency / voltage changes with the miner's numbers before and one hour after,
// plus an opt-in guard that puts the previous setting back once if a change leaves a chip with too many errors.

#define JR_SRC_WEB   0
#define JR_SRC_GUARD 1

void journal_init();
// ghs = 10 minute hashrate, watts = power now, worstCe = worst chip error share in % (-1 unknown)
void journal_note(uint16_t oldF, uint16_t oldV, uint16_t newF, uint16_t newV, uint8_t src, double ghs, double watts, double worstCe);
// once a minute: fills in the "after" numbers one hour after the last change
void journal_tick(double ghs, double watts, double worstCe);
size_t journal_to_json(char *buf, size_t cap);

// revert guard: armed after a change made from the web page (when the user switched the guard on)
void journal_guard_arm(uint16_t prevF, uint16_t prevV, uint16_t newF, uint16_t newV, double worstCeBefore);
// once a minute; returns true once, with the setting to put back, when the chip errors stayed above limitPct for 30 minutes
bool journal_guard_tick(double worstCe, double limitPct, uint16_t curF, uint16_t curV, uint16_t *toF, uint16_t *toV);

// the miner's numbers now (10 minute hashrate in GH/s, power in W, worst chip error share in %, -1 unknown)
void journal_read_now(double *ghs10, double *watts, double *worstCe);

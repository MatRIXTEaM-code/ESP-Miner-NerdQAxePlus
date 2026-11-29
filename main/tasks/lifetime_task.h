#pragma once

#include <stdint.h>

// Running totals that survive reboots and firmware updates: time the miner has been up,
// shares the pool accepted, and energy the board has used. Saved to flash every 30 minutes.
uint64_t lifetime_uptime_s();
uint64_t lifetime_shares();
double   lifetime_energy_wh();

void lifetime_task(void *pvParameters);

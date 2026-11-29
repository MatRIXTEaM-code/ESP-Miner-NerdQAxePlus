#pragma once

// Two opt-in safety/efficiency helpers, both OFF by default:
//  - Power cap: if board power stays above the limit, step the frequency down to the next lower value
//    the board supports (never up).
//  - Auto-tune: slowly lowers the core voltage in 10 mV steps at the current frequency, never below a
//    floor, and goes back to the last stable value as soon as errors or rejects rise. It only ever
//    lowers voltage, so it cannot add heat.
// Changes go through Config (RAM document, flushed by the config task) and are noted in the events log.
void autotune_task(void *pvParameters);

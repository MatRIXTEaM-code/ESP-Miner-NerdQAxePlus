#pragma once
// true when the miner has crashed 3 times in a row shortly after boot. Optional
// features (event log, lifetime counters, health alerts) are then not started so
// the core mining and web interface keep working. Cleared by a power cycle.
extern bool g_safe_mode;

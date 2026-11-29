#pragma once

// Watches the miner and sends a Discord alert when the hashrate drops sharply or the ASIC gets hot.
// Off by default (alrt_hlth_en). At most one alert of each kind per hour.
void alert_monitor_task(void *pvParameters);

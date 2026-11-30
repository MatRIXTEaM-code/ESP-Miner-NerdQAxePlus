#pragma once

// Improv Wi-Fi over the serial/USB port (https://www.improv-wifi.com), so the browser installer can
// hand the miner its Wi-Fi name and password right after flashing.
//
// Safe by design:
//  - only listens on the console UART, and only answers packets that start with "IMPROV";
//  - accepts Wi-Fi settings only in the first 90 s after power-up or while the miner has no Wi-Fi connection;
//  - the settings go through Config (same path as the web page) and the miner then restarts.
void improv_task(void *pvParameters);

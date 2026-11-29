#pragma once

// Publishes miner status to an MQTT broker, with optional Home Assistant
// auto-discovery. Off by default. Never writes flash; the MQTT client runs in
// its own task.
void mqtt_task(void *pvParameters);
bool mqtt_connected();

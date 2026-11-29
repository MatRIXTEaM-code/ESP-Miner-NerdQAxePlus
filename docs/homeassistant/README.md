# Home Assistant dashboard for the NerdQAxe++

1. In the miner's Settings page, turn on MQTT and enter your broker. Leave "Home Assistant discovery" on.
2. The miner appears in Home Assistant as a device with 19 sensors (Settings, Devices & services, MQTT).
3. Open `dashboard.yaml`, replace `merpolrpu1` with your miner's hostname in lower case (the entity ids look like `sensor.<hostname>_hashrate_1m`), and paste it into a dashboard (Edit, Raw configuration editor) as a new view.
4. `automations.yaml` holds two optional alerts (hashrate drop, overheating). Replace the hostname the same way and the `notify.notify` service with your own.

Check the real entity ids under Settings, Entities if a card shows "Entity not found".

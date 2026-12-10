# Using the miner as a heater with Home Assistant

This needs firmware from the v1.2 line (MQTT power cap control). Nothing here changes mining safety limits: the miner still protects itself with its own temperature limits, and the power cap only ever holds the power down.

## 1. Turn it on
1. Settings, MQTT: enter your broker address, user and password, tick **Home Assistant auto-discovery**, and save.
2. Tick **Let Home Assistant set the power cap** and save. It is off by default.
3. In Home Assistant the miner appears as a device with a **Power cap** number (0 to 300 W, steps of 5). 0 means no cap.

## 2. Safety notes
- Anyone who can publish to your MQTT broker can change the cap, so use a broker password and keep the broker on your home network.
- The miner accepts a new cap at most once a minute, only 0 or 15 to 300 W, and logs each change in its event log.
- A cap holds power down by lowering the frequency; it cannot push the miner above its normal settings. Heat output is about the board power in watts.

## 3. Example: keep a room warm
Replace the entity names with yours.

```yaml
automation:
  - alias: "Miner heater: low cap when the room is warm"
    trigger:
      - platform: numeric_state
        entity_id: sensor.living_room_temperature
        above: 21
    action:
      - service: number.set_value
        target: { entity_id: number.merpolrpu1_power_cap }
        data: { value: 40 }

  - alias: "Miner heater: full power when the room is cold"
    trigger:
      - platform: numeric_state
        entity_id: sensor.living_room_temperature
        below: 19
    action:
      - service: number.set_value
        target: { entity_id: number.merpolrpu1_power_cap }
        data: { value: 0 }
```

Use a gap between the two temperatures (here 19 and 21) so the cap does not flip back and forth.

## 4. Limits
- Home Assistant cannot switch the miner off or restart it with this feature. Use the miner's own web page for that.
- Heating a room with a miner is only worthwhile when you would heat with electricity anyway. Check the Lab page's heating cost figures.

## Room thermostat (v1.3)

The miner can hold a room temperature by itself. Turn on **Room thermostat** in Settings, MQTT and Home Assistant, pick the target temperature and the lowest and highest power it may use, and save. Then send the room temperature to the miner every few minutes. The miner moves its power cap 10 W up or down, at most once every 10 minutes, and keeps it between your two limits. If no temperature arrives for 20 minutes it leaves the cap alone. It is off by default, and the miner's own temperature limits always stay in force.

Home Assistant automation (replace the sensor name and the topic with yours; the topic is `<base topic>/set/room_temp`):

```yaml
automation:
  - alias: Send room temperature to the miner
    trigger:
      - platform: time_pattern
        minutes: "/5"
    action:
      - service: mqtt.publish
        data:
          topic: nerdqaxe/MerPOLRPU2/set/room_temp
          payload: "{{ states('sensor.living_room_temperature') | float(0) | round(1) }}"
```

While the thermostat is on, the power cap from Home Assistant is ignored, because the thermostat owns the cap. A power cap time window set on the miner still applies inside its hours.

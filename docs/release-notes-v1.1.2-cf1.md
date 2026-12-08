# v1.1.2-cf1 (pre-release)

Web UI improvements and fixes on top of v1.1.0-cf1. No mining or safety logic changed.

**Always flash the firmware and `www.bin` from the same release.** The web UI warns on every page if they do not match.

**Before you update:** open Settings and export a backup. A normal update keeps your settings.

## What is new
- Dashboard: setup checklist (pool, backup pool, notifications, timezone; can be hidden in Settings) and lifetime totals.
- Settings: °C / °F switch (the history chart and Lab stay in °C) and a warning when you leave with unsaved changes.
- Wall display: dim mode, clock, save picture (PNG), screen-reader announcements and better contrast.
- Lab: Octopus Agile half-hourly prices (UK, fetched by your browser, nothing sent from the miner) and a BTU/h tile.
- Translations for the Wall and checklist in 9 languages (the rest of the Lab is still English).
- Accessibility: visible focus rings and a skip-to-content link.

## Fixed (from v1.1.1)
- Welcome card and notice banners were never shown because of a layout bug.
- Alert toggles now line up.

## Tested on
- NerdQAxe++ (BM1370): one unit has run this web UI for over 24 hours at 600 MHz / 1150 mV with no resets. Other boards build in CI but are untested.

## Not included
- The target-temperature marker (the miner does not report a target to the dashboard).
- HTTPS, MQTT / Home Assistant and the Angular major upgrade are planned for v1.2.

## Files
- `esp-miner-<board>.bin` and `www.bin` for each board. SHA256 values:

| File | SHA256 |
|---|---|
| `esp-miner-NerdAxe.bin` | `da7621369541817b3250bfe0411b9eded0a6434c40c22dec701e8ca6647645f2` |
| `esp-miner-NerdAxeGaia.bin` | `b98b96322376b8cd727352e728da317b1221205951dc438325a502f5bfff8475` |
| `esp-miner-NerdAxeGamma.bin` | `2cc4ed60940a72b06fc08dd794fc462fd53c1e92fc5ab83e39898dda1d24231b` |
| `esp-miner-NerdEKO.bin` | `0c7b5bf23258bb2cf452a54a0d96613d2a220327385bf1282ed590832e2c6d0d` |
| `esp-miner-NerdHaxe-Gamma.bin` | `e91e678624be796504b6061df52b0fd8111171178a87fa9322c6fb0f7c4cdf2d` |
| `esp-miner-NerdOCTAXE+.bin` | `97400d50726fabc8815e427ef6d6f0b54ee48439d7f11d81cf45a6443ee170a6` |
| `esp-miner-NerdOCTAXE-Gamma.bin` | `28858d15c6d8102dd0f2d0b9065ffd2ca29f491ae0f549e2774ee059357b66e4` |
| `esp-miner-NerdQAxe++.bin` | `3089a96330d06df45746942c23ed3fcb253decc26673848e71b1389c0351b3aa` |
| `esp-miner-NerdQAxe+.bin` | `d1ed3314875b8bf26a0624094342cf67d214302b32475f5c77f952e4ef0110bf` |
| `esp-miner-NerdQX.bin` | `905f677d658cf5a8ff91fe0401623b9b66475b893faf19ac4c02770150c0e0b0` |
| `esp-miner-Q1370.bin` | `d84b20e2727f4ca8be0cfdc786da0a7b4731caba6de150cc2447ad9b0ca663c1` |
| `esp-miner-Q1373.bin` | `4089e910d8c9113feb86e0da438e4db8a351fd0e841217507b9046749b585262` |
| `www.bin` | `66a5920aa5e44968476bb6c0e513e861ac195bc2661703f631d533dffa742906` |

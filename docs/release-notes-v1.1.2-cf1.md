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
- `esp-miner-<board>.bin` and `www.bin` for each board. SHA256 values are added below once the release build is done.

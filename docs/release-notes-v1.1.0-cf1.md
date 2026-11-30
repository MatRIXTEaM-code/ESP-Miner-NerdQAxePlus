# v1.1.0-cf1 (pre-release)

First public pre-release of the CopyForge fork. Built from the upstream NerdQAxe+ firmware with a new web UI and a set of safety and efficiency features.

**Always flash the firmware and `www.bin` from the same release.** The web UI warns on every page if they do not match.

**Before you update:** open Settings and export a backup. A normal update keeps your settings, but a backup is free.

## What is new
- CopyForge theme, welcome card, health tag and setup checklist.
- Efficiency Lab: sweeps, eco window, power cap, opt-in auto-tune (undervolt only), solo odds, running cost, 90-day log, live trace, chip check.
- Safe mode after repeated crashes, last-known-good settings, backup Wi-Fi network, optional pool watchdog, optional thermal step-down.
- Alerts (Discord, ntfy, webhook) for hashrate drops, heat, pool loss and maintenance drift, plus an events list.
- Security: private-network allowlist, DNS-rebinding guard, optional OTP login, rate limiting.

## Defaults
- MQTT is off. The pool watchdog, thermal step-down and auto-tune are off. OTP login is off: turn it on if others share your network.

## Tested on
- NerdQAxe++ (BM1370), two units. Other boards build in CI but are **untested** with the new features.

## Experimental / untested
- Bad-update rollback: a new firmware that resets within 60 seconds of starting is replaced by the previous one. It needs a USB flash to take effect and is untested on real update failures.
- Backup Wi-Fi switching and the pool watchdog are tested only on the bench.
- Serial Wi-Fi setup (Improv) is in the code but did not work in testing. Use the miner's setup page instead.

## Known issues
- A chip with noticeably higher hardware errors than the others (chip 1 on both test units) is flagged in the Lab. Reseating or re-pasting it may help.

## Files
- `esp-miner-<board>.bin` and `www.bin` for each board, plus `SHA256SUMS`.

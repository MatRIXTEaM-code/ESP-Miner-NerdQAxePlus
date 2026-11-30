# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's private reporting instead:
**Security** tab of this repository, then **Report a vulnerability**.

Include the firmware version (shown in the web UI footer and on the System page), what you did and what happened. You will get a reply as soon as possible. This is a small, volunteer-run project, so there is no fixed response time.

## What the firmware protects, and what it does not

- The web UI and API only answer devices on your private network and requests addressed to an IP or a local name (protection against DNS rebinding).
- Changes can be locked behind a one-time-code (OTP) login. It is **off by default**: turn it on under Security if other people share your Wi-Fi.
- The web UI is plain HTTP. Do not expose the miner to the internet and do not put it on a guest network.
- MQTT is off by default. If you use it, prefer `mqtts`.
- The recovery page bypasses OTP on purpose, so a locked-out owner can recover the miner. Anyone with physical access to the miner can do the same.

## Supported versions

Only the latest release of this fork receives fixes.

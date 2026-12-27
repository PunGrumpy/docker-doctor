---
"@docker-doctor/cli": patch
---

A very long path such as `../../../…` in a volume, a device, a `build` or a `COPY` no longer holds up the scan. On Node.js 240 KB of it took a minute.

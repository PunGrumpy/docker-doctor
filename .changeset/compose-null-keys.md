---
"@docker-doctor/cli": patch
---

A Compose file with an empty or null mapping key, such as `~: {image: nginx}`, is now refused with the line and column, as `docker compose` refuses it. The scan used to report the service as `''` with no line, and an ignore comment above it did nothing. A null key in a mapping that `<<` merges is left out, as Compose leaves it out.

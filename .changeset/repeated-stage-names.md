---
"@docker-doctor/cli": patch
---

When two stages have the same name, `FROM <name>` builds on the nearest one above it, as in BuildKit. `avoid-dev-dependencies`, `clean-package-cache`, `minimize-layers` and `prefer-slim-base` read the first one, so they could report a stage the image does not hold and miss one it does.

---
"@docker-doctor/cli": patch
---

When two stages have the same name, `FROM <name>` builds on the nearest one above it, as in BuildKit. `avoid-dev-dependencies`, `clean-package-cache`, `minimize-layers`, `prefer-slim-base` and `require-labels` read the first one, so they could report a stage the image does not hold and miss one it does. A scan that passed `--fail-on warning` can now fail on a stage that was missed.

---
"@docker-doctor/cli": patch
---

`use-multi-stage` now also suggests a separate build stage when a Dockerfile with a single `FROM` runs `go build`.

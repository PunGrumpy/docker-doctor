---
"@docker-doctor/cli": patch
---

`require-healthcheck` reports a Dockerfile whose only `HEALTHCHECK` is in a stage that the final image copies from and does not build on. Such a file has one image to build, and that image has no health check.

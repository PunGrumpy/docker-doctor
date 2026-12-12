---
"@docker-doctor/cli": patch
---

`pin-service-image` and `pin-model-version` now judge a Compose image or model by its interpolation default, so `image: redis:${REDIS_TAG:-latest}` is reported as the `latest` tag. A reference that still depends on a variable with no default is still skipped.

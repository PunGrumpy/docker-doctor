---
"@docker-doctor/cli": patch
---

`pin-service-image` no longer reports a service that runs an image another service builds, in the same file or in the override Compose loads with it, or a service with `pull_policy: never`. It still reports a service whose `pull_policy`, such as `always` or `daily`, pulls over the built image.

---
"@docker-doctor/cli": patch
---

A service with a `provider` no longer gets findings for container settings such as `privileged` or `volumes`. Compose hands that service to the provider and starts no container for it.

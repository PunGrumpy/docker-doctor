---
"@docker-doctor/cli": patch
---

`require-healthcheck` no longer reports a `dockerfile_inline` whose Compose service sets a `healthcheck` with a `test`. A Dockerfile that a service builds is still reported, because its image can also run without that service.

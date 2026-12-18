---
"@docker-doctor/cli": patch
---

`require-restart-policy` and `require-resource-limits` no longer report a service that a `compose.override.yaml` or a `compose.<env>.yaml` only adds to, such as ports, when the base file has `include` and the service has neither `image` nor `build`. An included file defines that service, and the scan does not read included files.

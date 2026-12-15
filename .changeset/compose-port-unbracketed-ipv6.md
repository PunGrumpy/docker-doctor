---
"@docker-doctor/cli": patch
---

`no-exposed-unauthenticated-service` and `no-docker-socket-mount` no longer report a Compose port bound to IPv6 loopback without brackets, such as `"::1:11434:11434"`. An unbracketed `":::11434:11434"` binds every interface and is still reported.

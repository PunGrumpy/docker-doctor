---
"@docker-doctor/cli": patch
---

`no-exposed-unauthenticated-service` and `no-docker-socket-mount` now also report a Compose port bound to `::0`, `0:0:0:0:0:0:0:0` or `::ffff:0.0.0.0`. Each of them binds every interface, as `::` and `0.0.0.0` do.

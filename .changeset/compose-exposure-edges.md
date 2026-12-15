---
"@docker-doctor/cli": patch
---

`no-exposed-unauthenticated-service` and `no-docker-socket-mount` now read an unbracketed IPv6 host address in a port, so `::1:11434:11434` is loopback, not every interface.

`no-docker-socket-mount` no longer exempts a socket proxy that uses `network_mode: host`, which listens on every host interface.

Compose rules now resolve a nested interpolation default such as `${BIND:-${FALLBACK:-0.0.0.0}}`, so port exposure, image pinning, socket proxy settings and bind mounts judge the default value.

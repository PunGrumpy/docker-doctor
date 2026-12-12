---
"@docker-doctor/cli": patch
---

`no-docker-socket-mount` now reports a Windows service that mounts the Docker engine pipe in the long `volumes` syntax with `type: npipe`. Before, a long-syntax mount was caught only when its type was `bind` or left out.

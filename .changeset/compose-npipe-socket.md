---
"@docker-doctor/cli": patch
---

`no-docker-socket-mount` now reports a Windows service that mounts the Docker engine pipe in the long `volumes` syntax with `type: npipe`. Before, only the short syntax was caught.

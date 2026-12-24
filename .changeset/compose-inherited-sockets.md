---
"@docker-doctor/cli": patch
---

`no-docker-socket-mount` reports a service that takes the raw Docker socket from a read-only socket proxy with `volumes_from`, and a `pre_start` step of the proxy that runs another image. Only the proxy itself may mount the socket, but nothing followed its mounts to the containers that inherit them.

---
"@docker-doctor/cli": minor
---

`no-docker-socket-mount` now reports three more ways to hand a container the Docker engine: Docker Desktop's `docker.sock.raw`, any bind mount onto `/var/run/docker.sock`, such as a Podman socket, and a mount of the whole `/var/run` or `/run` directory, read-only or not. Each of these mounts now gives one error instead of a broad bind mount warning.

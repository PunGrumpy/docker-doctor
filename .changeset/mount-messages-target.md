---
"@docker-doctor/cli": patch
---

`no-docker-socket-mount`, `no-broad-bind-mount` and `prefer-read-only-bind-mount` say where in the container the mount lands: `Service 'web' bind-mounts the Docker socket at '/var/run/docker.sock'`. Two mounts of one host path, such as `["/etc:/a", "/etc:/b"]`, had the same message and could not be told apart. Fingerprints do not change.

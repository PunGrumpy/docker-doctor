---
"@docker-doctor/cli": patch
---

`no-broad-bind-mount`, `prefer-read-only-bind-mount` and `no-docker-socket-mount` read a host path as Compose does. `~/..` is `/home`, `${HOME:?}/.ssh` and `${USERPROFILE}/.aws` are the home directory, `type: ${T:-bind}` is a bind mount, and `${XDG_RUNTIME_DIR}/podman/podman.sock` is an engine socket. All of them had no finding. A variable without a default now counts as a name, so `/var/lib/${APP}` and `/home/${USER}/site` are no longer reported as `/var/lib` and `/home`.

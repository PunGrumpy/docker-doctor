---
"@docker-doctor/cli": patch
---

`no-broad-bind-mount` now knows more names of the same host directories: the `C:` drive as `/mnt/c`, `/host_mnt/c` or `/c`, the macOS paths `/private/etc` and `/private/var`, and the state directories of Podman, the kubelet and the Docker snap.

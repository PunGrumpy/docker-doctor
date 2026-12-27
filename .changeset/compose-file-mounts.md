---
"@docker-doctor/cli": patch
---

`no-docker-socket-mount` and `no-broad-bind-mount` read the `file` of a top-level `configs` or `secrets` entry, which Compose bind-mounts into every container that uses it. A config with `file: /var/run/docker.sock` or `file: /` had no finding. An ordinary file such as `~/.npmrc` still passes. An override that holds only `volumes`, `configs` or `secrets` is now merged over its base too, so it can no longer turn a named volume into the root of the host unseen.

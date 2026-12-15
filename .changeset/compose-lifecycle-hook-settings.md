---
"@docker-doctor/cli": minor
---

The Compose security rules now read lifecycle hooks. A `pre_start` step runs in its own container, so `no-privileged-service`, `no-host-namespaces`, `no-weakened-confinement`, `no-docker-socket-mount`, `no-broad-bind-mount`, `prefer-read-only-bind-mount` and `no-plaintext-secrets` check it like a service. On `post_start` and `pre_stop` hooks, `privileged: true` and a literal secret in `environment` are reported.

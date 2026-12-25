---
"@docker-doctor/cli": patch
---

The command of a `develop.watch` trigger with `action: sync+exec` is now checked like a `post_start` hook: `no-privileged-service` reports `privileged: true` on it, and `no-plaintext-secrets` reports a literal secret in its `environment`.

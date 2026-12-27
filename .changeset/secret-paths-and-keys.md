---
"@docker-doctor/cli": patch
---

`no-secrets-in-env` and `no-plaintext-secrets` find a base64 key that starts with `/`, which they took for a path. They no longer report a relative or Windows path under a secret name, such as `GOOGLE_APPLICATION_CREDENTIALS=./gcp.json`, or a setting such as `REDIS_AUTH=none`.

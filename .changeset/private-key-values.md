---
"@docker-doctor/cli": patch
---

`no-secrets-in-env` and `no-plaintext-secrets` find a PEM private key under any key, as in `ENV TLS_PEM="-----BEGIN PRIVATE KEY-----\n..."`.

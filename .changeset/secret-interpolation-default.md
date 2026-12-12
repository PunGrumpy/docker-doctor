---
"@docker-doctor/cli": patch
---

A secret written as the default of an interpolation, such as `POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-hunter2}`, is now reported by `no-plaintext-secrets` and `no-secrets-in-env`, and the default is masked in every report. A plain `${VAR}` reference is still clean.

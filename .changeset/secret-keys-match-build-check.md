---
"@docker-doctor/cli": patch
---

The secrets rules now read a key the way Docker's `SecretsUsedInArgOrEnv` build check does. `no-secrets-in-env`, `no-secrets-in-args` and `no-plaintext-secrets` report keys with `passwd`, `pword`, `psw`, `credential` or `credentials`, such as `DB_PASSWD` and `GCP_CREDENTIALS`. A key with a `public` word, such as `NEXT_PUBLIC_API_KEY`, is no longer reported, since frameworks ship those values to the browser.

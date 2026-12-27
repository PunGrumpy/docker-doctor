---
"@docker-doctor/cli": patch
---

The message of `no-secrets-in-env` names a secret by the last part of its key. For a connection string such as `ENV DSN="Database=my hunter2;Password=..."` it quoted the text in front of `Password`, which can be a secret.

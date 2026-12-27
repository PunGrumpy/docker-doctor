---
"@docker-doctor/cli": patch
---

`no-secrets-in-env` finds a secret behind a key in quotes, as in `ENV "DB_PASSWORD"=hunter2`, and in the first word of a value, as in `ENV JAVA_OPTS="-Ddb.password=hunter2 -Xmx1g"`. It compared the key with its quotes, and it read a value from its second word on. The name of a login method, as in `--auth=scram-sha-256` or `--auth-local=trust`, is no secret.

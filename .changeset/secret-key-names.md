---
"@docker-doctor/cli": patch
---

`no-secrets-in-env` and `no-plaintext-secrets` know more names of secrets: `MYSQL_PWD`, `DB_PW`, `SSH_PASSPHRASE`, `API_KEYS`, `REDIS_PASSWORDS`, `DB_PASSWORD2`, Laravel's `APP_KEY`, and names in another spelling, such as `clientSecret`, `app.jwt.secret`, `Jwt__Key` and `X-API-KEY`. They no longer report a name that only describes a credential, such as `AUTH_HOST`, `AUTH_SOURCE`, `ACCESS_TOKEN_LIFETIME`, `PASSWORD_HASHER` or `DB_SECRET_ARN`.

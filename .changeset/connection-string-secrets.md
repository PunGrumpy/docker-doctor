---
"@docker-doctor/cli": patch
---

`no-secrets-in-env` and `no-plaintext-secrets` find a password or token that a value names itself, whatever the key is: in an ADO.NET, JDBC, libpq or Go connection string, a query such as `?token=hunter2`, a JSON object and an `Authorization: Bearer` header. `ConnectionStrings__Default: Server=db;Password=hunter2` had no finding.

---
"@docker-doctor/cli": patch
---

`no-secrets-in-env` and `no-plaintext-secrets` find a password or token that a value names itself, whatever the key is: in an ADO.NET, JDBC, libpq or Go connection string (`app:hunter2@tcp(db:3306)/app`, the short `app:hunter2@/app`, or a list of them), an Oracle one (`jdbc:oracle:thin:app/hunter2@//db:1521/app`), a query such as `?token=hunter2`, a JSON object and an `Authorization: Bearer` header. A slot such as `Password={1}` or `{user}:{password}@tcp({host})` is no secret. `ConnectionStrings__Default: Server=db;Password=hunter2` had no finding.

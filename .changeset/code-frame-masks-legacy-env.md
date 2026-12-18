---
"@docker-doctor/cli": patch
---

The `--verbose` code frame now masks a secret in a continued `ENV KEY value`, in `ONBUILD ENV`, and inside a quoted value such as `ENV PGCONNINFO="host=db password=..."`.

---
"@docker-doctor/cli": patch
---

A `--` behind the keyword of an instruction no longer hides what the instruction does. BuildKit takes such a `--` for the end of the flags and drops it, so `USER -- root` runs the container as root and `ENV -- DB_PASSWORD hunter2` puts a password in the image. A Dockerfile with that `USER` line scored 100. `no-root-user`, `no-secrets-in-env` and every other rule now read the instruction without the `--`, in an `ONBUILD` too, and the code frame hides the password. `CMD -- ["node"]` is no longer reported by `use-exec-form`.

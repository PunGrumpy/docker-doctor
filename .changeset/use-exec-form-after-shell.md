---
"@docker-doctor/cli": patch
---

`use-exec-form` no longer reports a shell-form `CMD` or `ENTRYPOINT` once the stage sets `SHELL`, or is built from an earlier stage that set it, matching Docker's own build check. A new base image still resets the shell, so a shell-form command after it is still reported.

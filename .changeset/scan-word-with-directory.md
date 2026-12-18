---
"@docker-doctor/cli": patch
---

`docker-doctor scan .` and `docker-doctor check some/dir` used to fail with Commander's "too many arguments" error. They now exit 1 with the same unknown command message as `docker-doctor scan` and name the command to run instead, such as `docker-doctor .`. The words `scan`, `check`, `lint` and `run` get this hint. A directory with one of those names is still scanned as before.

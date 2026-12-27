---
"@docker-doctor/cli": patch
---

`use-pipefail` no longer reports a pipe that only reads from `echo` or `printf`, as in `echo "$SUM  app.tgz" | sha256sum -c -`. Those do not fail, so `pipefail` changes nothing.

---
"@docker-doctor/cli": patch
---

`--verbose` hides the value of an `ARG` in a `dockerfile_inline` that an `ENV` below it passes on with `$$`, as in `ARG PG=hunter2` and `ENV PGPASSWORD=$$PG`. The finding was there, and the code frame printed the value.

---
"@docker-doctor/cli": patch
---

The code frame of `--verbose` now masks the whole value of a secret in an `ENV`, `ARG` or `LABEL`. `ENV DB_PASSWORD=<first>&<rest>` printed `ENV DB_PASSWORD=***&<rest>`, and a `;`, a `|`, an escaped blank, an escaped quote or a second quoted part cut the mask short in the same way. A key in quotes and a secret inside another value are masked too, such as `-o username=me,password=<value>` for a network mount and `JAVA_OPTS=-Dpassword=<value>`.

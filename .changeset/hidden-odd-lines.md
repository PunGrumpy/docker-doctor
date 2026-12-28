---
"@docker-doctor/cli": patch
---

A Compose list entry that ends in a colon, such as `- DSN=Pwd=<value>;:`, no longer shows its value in the code frame of `docker-doctor --verbose`. The same holds for a value with a colon or a blank in it, a value on the lines below its key, and a connection string or a value in a comment, a `RUN` or a heredoc, and for a password piped to `/usr/sbin/chpasswd`. A message no longer quotes a value that YAML reads as a part of a key, which also reached `--json` and the pull request comment.

---
"@docker-doctor/cli": patch
---

A Compose list entry that ends in a colon, such as `- DSN=Pwd=<value>;:`, no longer shows its value in the code frame of `docker-doctor --verbose`. The same holds for a value with a colon or a blank in it, a value on the lines below its key, a connection string or a value in a comment, a `RUN` or a heredoc, and a password piped to `/usr/sbin/chpasswd`. A message no longer quotes a value that YAML reads as a part of a key or a service name, which also reached `--json` and the pull request comment. The warning about an unknown rule in an ignore comment hides such a value too.

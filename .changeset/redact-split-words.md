---
"@docker-doctor/cli": patch
---

The code frame of `--verbose` now masks a secret that a line break splits in any instruction. In `RUN export DB_PASSWORD=ab\` with the rest of the value on the next line, it printed the rest. It also printed the value behind a flag that a line break splits, such as `--pass\` above `word <value>`. The escape character at the end of a line stays visible when the secret ends in front of it. A flag with one dash (`-password <value>`) and a quoted value after a flag (`--password "two words"`) are masked whole too.

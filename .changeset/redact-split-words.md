---
"@docker-doctor/cli": patch
---

The code frame of `--verbose` now masks a secret in a Dockerfile when a line break sits inside its key, its flag or the value itself. BuildKit joins `ENV DB_PASS\` and `WORD=<value>` on the next line into one word, but the frame read the two lines apart and printed the value. The escape character at the end of a line stays visible. A flag with one dash (`-password <value>`) and a quoted value after a flag (`--password "two words"`) are masked whole too.

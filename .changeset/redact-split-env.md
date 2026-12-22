---
"@docker-doctor/cli": patch
---

The `--verbose` code frame hides an `ENV` or `ARG` secret that a line break splits. BuildKit joins `ENV DB_PASS\` and `WORD=<value>` on the next line into one word, but the frame read the two lines apart and printed the value.

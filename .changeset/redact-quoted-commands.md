---
"@docker-doctor/cli": patch
---

The code frame of `--verbose` now masks a quoted secret in a command that stands in double quotes itself, as in `S="$(PGPASSWORD="<value>" psql)"` and the same with backticks. The mask paired the quote before `$(` with the first one inside and left the secret in the frame.

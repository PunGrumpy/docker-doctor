---
"@docker-doctor/cli": patch
---

The `--verbose` code frame now masks a secret in an `ENV`, `ARG` or `LABEL` that has a byte order mark or an unusual blank, such as a no-break space or a form feed, in front of it or after the keyword. BuildKit reads those as blanks. The frame knew only the space and the tab, so `ENV API_KEY value` on the first line of a file with a byte order mark printed the value.

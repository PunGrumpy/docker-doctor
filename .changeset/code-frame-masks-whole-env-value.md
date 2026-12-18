---
"@docker-doctor/cli": patch
---

The `--verbose` code frame now masks the whole value of an `ENV` or `ARG` secret: a value that holds `;`, `&` or `|`, a value split by a line continuation in the middle of a word, a double-quoted value that holds an escaped quote, and an `ENV` on the first line after a byte order mark. Findings on a value with `;`, `&`, `|` or an escaped quote, on `ONBUILD ENV KEY value` and on a quoted value that holds `key=value` get a new fingerprint once, so a saved `--baseline` report shows them as new until it is saved again.

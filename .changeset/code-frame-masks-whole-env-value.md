---
"@docker-doctor/cli": patch
---

The `--verbose` code frame now masks the whole value of a Dockerfile `ENV` or `ARG` secret: a value that holds `;`, `&` or `|`, a value split by a line continuation in the middle of a word, a quoted value that holds an escaped quote or a space, and an `ENV` on the first line after a byte order mark. Findings on an `ENV` or `ARG` value that the frame used to show in part, because it went on past `;`, `&`, `|`, an escaped quote, an escaped space or a closing quote, get a new fingerprint once, as do findings on `ONBUILD ENV KEY value` and on a quoted value that holds `key=value`, so a saved `--baseline` report shows them as new until it is saved again.

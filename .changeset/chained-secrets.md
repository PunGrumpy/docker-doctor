---
"@docker-doctor/cli": patch
---

A message no longer shows a secret that reaches it through other variables. With `ARG DB_PASSWORD=...`, `ENV SRC=https://host/$DB_PASSWORD` and `ADD $SRC /a`, the message about the `ADD` now says that `$SRC` resolves to `'***'`. The same goes for `FROM` and `USER`, for a value from a stage or an `ONBUILD` above, and for the `build.args` of a Compose file. A plain value that comes through the name of a secret is hidden too: with `ARG TOKEN_UID=0`, `ARG U=$TOKEN_UID` and `USER $U`, the message says `'***'` and no longer `'0'`. The whole text is hidden when only a part of it is the secret, and so is the default or alternative of such a name, as in `${TOKEN:+0}`. No finding, score or fingerprint changes.

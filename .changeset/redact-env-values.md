---
"@docker-doctor/cli": patch
---

The `--verbose` code frame hides the whole value of each `ENV` and `ARG` secret that `no-secrets-in-env` reports. In `ENV DB_PASSWORD=ab;<rest>` it hid the value up to the `;` and printed the rest, and the same behind a `&`, a `|`, a quote or an escaped quote. It printed a quoted value in full when the line above left a quote open, as in `ENV GREETING="hello \`. It also hides a provider token, such as one of GitHub's, that a line break splits.

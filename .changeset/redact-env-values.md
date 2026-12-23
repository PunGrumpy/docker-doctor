---
"@docker-doctor/cli": patch
---

The `--verbose` code frame hides the whole value of each `ENV` and `ARG` secret that `no-secrets-in-env` reports. In `ENV DB_PASSWORD=ab;<rest>` it hid the value up to the `;` and printed the rest, and the same behind a `&`, a `|`, a quote or an escaped quote. It printed a quoted value in full when the line above left a quote open, as in `ENV GREETING="hello \`. Inside a longer value, it printed what follows a blank in a password with escaped quotes, as in `ENV DSN="host=db password=\"ab <rest>\""`, behind a quote, as in `ENV DSN='host=db password=ab" <rest>"'`, or behind an escaped blank. It did the same for a password at the start of such a value, as in `ENV DSN='password="ab"" <rest>"'`, which the rule does not report. It also hides a provider token, such as one of GitHub's, that a line break splits, and it reads the `ENV` and `ARG` lines of a heredoc the same way.

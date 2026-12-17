---
"@docker-doctor/cli": patch
---

A heredoc opened with a space after `<<`, as in `RUN cat << EOF > app.py`, is now read as one, as BuildKit reads it. Its body no longer turns into instructions, so a line such as `from flask import Flask` no longer starts a bogus stage, and the commands that `bash << EOF` runs are checked. `<<- EOF` and `<<-` alone no longer open a heredoc, which BuildKit does not do either.

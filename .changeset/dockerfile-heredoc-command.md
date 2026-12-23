---
"@docker-doctor/cli": patch
---

A `RUN` that is one heredoc word is read as the script that BuildKit runs, whatever stands behind the name. `RUN <<EOF)` with a closing line `EOF)` builds and runs its body, but the scan read no command in it and reported no `apt-get install` there. For `RUN <<EOF;true` it failed with "Unterminated heredoc".

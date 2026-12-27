---
"@docker-doctor/cli": patch
---

The error for a Dockerfile that cannot be read no longer quotes the file. It named the delimiter of an unterminated heredoc and the value of a bad `escape` directive, so `RUN login --password <<value` printed the password in the terminal, in `--json` output and in the pull request comment. It now names the line.

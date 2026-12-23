---
"@docker-doctor/cli": patch
---

The scan opens a heredoc exactly where BuildKit does. `RUN true <<''`, an apostrophe or a quote in a comment on the `RUN` line, `\ <<EOF` and `${VAR^^}` beside a `<<EOF` open no heredoc in BuildKit, but the scan took the lines below for its body, and a `USER root` there went unreported. `<<'a b'`, `<<EOF;` and `(cat <<EOF)` do open one, with `a b`, `EOF;` and `EOF)` as the delimiter. A Dockerfile without that closing line is now reported as unterminated, since BuildKit rejects it.

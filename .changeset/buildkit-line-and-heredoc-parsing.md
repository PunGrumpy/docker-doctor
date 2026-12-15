---
"@docker-doctor/cli": patch
---

A line that ends in an escaped escape character, such as `COPY a.txt C:\\`, no longer swallows the next instruction, so a secret in an `ENV` right after it is reported.

`RUN <<\EOF` no longer fails the scan, and the body of an `ONBUILD RUN`, `ONBUILD COPY` or `ONBUILD ADD` heredoc is no longer read as instructions.

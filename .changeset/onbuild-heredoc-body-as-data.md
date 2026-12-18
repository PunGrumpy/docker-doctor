---
"@docker-doctor/cli": patch
---

An `ONBUILD ADD`, `COPY` or `RUN` with a heredoc now treats the heredoc body as data, like the same instruction without `ONBUILD`. A URL in an `ONBUILD ADD <<EOF` body no longer reports `no-add-remote`, and body lines no longer appear in finding messages.

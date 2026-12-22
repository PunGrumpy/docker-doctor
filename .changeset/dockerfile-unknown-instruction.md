---
"@docker-doctor/cli": patch
---

A Dockerfile with a line that starts with no Dockerfile keyword, such as `USR root` or a stray `npm run build`, is now reported as a file that could not be analyzed, with the line number, and the scan exits 2. BuildKit rejects such a file, but the scan dropped the line and scored the rest. The message does not quote the line, since it may hold a secret. The scan still skips such a line in a template and under a `# syntax` frontend other than Docker's. It knows a template by a name such as `Dockerfile.j2`, `Dockerfile.template` or `Dockerfile.debian-template`, or by the line itself: one that holds a tag such as `{{ name }}`, `{% if dev %}`, `<% end %>` or `%{ if dev }`, or that starts like `$STEPS`, `@STEPS@`, `%STEPS%`, `<STEPS>` or `__STEPS__`. It also skips the line in a document such as `Dockerfile.md` or `Dockerfile.txt`, and in a file such as `dockerfile.site` unless it starts with `FROM`, `ARG` or a misspelled one such as `FRMO node:22`.

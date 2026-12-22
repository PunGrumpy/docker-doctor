---
"@docker-doctor/cli": patch
---

A Dockerfile with a line that starts with no Dockerfile keyword, such as `USR root` or a stray `npm run build`, is now reported as a file that could not be analyzed, with the line number, and the scan exits 2. BuildKit rejects such a file, but the scan dropped the line and scored the rest. The message does not quote the line, since it may hold a secret. The scan still skips such a line in a template and under a `# syntax` frontend other than Docker's. It knows a template by a line that starts with a tag such as `{{ name }}`, `{% if dev %}` or `%{ if dev }`, by such a tag that one instruction leaves open, by `%%NAME%%`, by `@NAME@`, `__NAME__`, `%NAME%` or a lone `$NAME` where an instruction should start, and by a name such as `Dockerfile.j2` or `Dockerfile.template`. It also skips the line in a document such as `Dockerfile.md` or `Dockerfile.txt`, and in a file such as `dockerfile.site` that starts with no `FROM`, no `ARG` and no word in capitals.

---
"@docker-doctor/cli": patch
---

A Dockerfile with a line that starts with no Dockerfile keyword, such as `USR root` or a stray `npm run build`, is now reported as a file that could not be analyzed, with the line number, and the scan exits 2. BuildKit rejects such a file, but the scan dropped the line and scored the rest. The message does not quote the line, since it may hold a secret. A template line (`{{ }}`, `{% %}`, `<% %>`, `@NAME@`, `%%NAME%%`, `__NAME__`, `$NAME`) and a `# syntax` frontend other than Docker's still skip the line.

---
"@docker-doctor/cli": patch
---

On a Dockerfile without a FROM, `require-labels` points at the first instruction, and so does `no-root-user` when the file sets no USER. They pointed at line 1, which could hold a comment, and a `docker-doctor-ignore` comment above the first instruction did not silence them.

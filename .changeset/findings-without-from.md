---
"@docker-doctor/cli": patch
---

On a Dockerfile without a FROM, `no-root-user` and `require-labels` point at the first instruction. They pointed at line 1, which could hold a comment, and a `docker-doctor-ignore` comment above the first instruction did not silence them.

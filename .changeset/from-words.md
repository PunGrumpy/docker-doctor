---
"@docker-doctor/cli": patch
---

The Dockerfile rules read the base of a `FROM` as BuildKit does. They now drop quotes, so `FROM "node:latest"` is reported as unpinned and `FROM "dhi.io/node:22"` is no longer reported as root. They also follow `${V:+word}`, `${V#prefix}`, `${V%suffix}`, `${V/old/new}` and a variable inside a fallback.

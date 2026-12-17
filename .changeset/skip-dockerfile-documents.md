---
"@docker-doctor/cli": patch
---

Documents and tests named like a Dockerfile, such as `dockerfile.md`, `dockerfile.txt`, `dockerfile.test.ts` and `dockerfile.d.ts`, are no longer scanned as Dockerfiles unless they start with `FROM` or `ARG`. A real `Dockerfile.txt` or `Dockerfile.node.js` is still scanned.

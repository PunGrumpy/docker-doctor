---
"@docker-doctor/cli": patch
---

The avoid-dev-dependencies help now suggests `npm prune --omit=dev` instead of `npm prune --production`, which npm reports as deprecated.

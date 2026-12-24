---
"@docker-doctor/cli": patch
---

`no-root-user` reports a Compose service with `user: root` or `user: "0:0"`, which runs the container as root over a clean Dockerfile. One-shot jobs, `pre_start` steps and hooks may still do so.

---
"@docker-doctor/cli": patch
---

`no-root-user` follows an `ONBUILD USER` into a stage of the same Dockerfile that builds on it. It now reports a final stage that such a trigger turns back to root, and no longer reports one that a trigger gives a non-root user.

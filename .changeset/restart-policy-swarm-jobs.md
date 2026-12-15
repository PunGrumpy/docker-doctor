---
"@docker-doctor/cli": patch
---

`require-restart-policy` no longer reports a service with `deploy.mode: replicated-job` or `global-job`. Swarm runs such a job to completion, so `restart: always` is the wrong advice for it.

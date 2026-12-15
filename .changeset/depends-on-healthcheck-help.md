---
"@docker-doctor/cli": patch
---

`use-depends-on-condition` no longer tells you to wait with `condition: service_healthy` on a dependency that sets no `healthcheck`, because `docker compose up` stops with an error when it does. The finding now names each listed service without a healthcheck and asks for one first, or points to `service_completed_successfully` for a one-shot job. A healthcheck the base Compose file sets counts for a list in its override.

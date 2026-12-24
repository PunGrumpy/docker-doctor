---
"@docker-doctor/cli": patch
---

`use-depends-on-condition` no longer reports a `depends_on` list once the other file of the pair gives each entry a condition such as `service_healthy`. Compose merges the two, so the service does wait.

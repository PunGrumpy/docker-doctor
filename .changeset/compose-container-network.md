---
"@docker-doctor/cli": patch
---

`no-exposed-unauthenticated-service` now follows `network_mode: container:<name>` to the service that sets this `container_name`, as it does for `service:<name>`.

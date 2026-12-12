---
"@docker-doctor/cli": patch
---

`no-exposed-unauthenticated-service` now reports a Compose service that runs the `docker/model-runner` image and publishes its port on all interfaces or uses `network_mode: host`. Docker Model Runner's API has no authentication, so anyone who can reach the port can pull and run models.

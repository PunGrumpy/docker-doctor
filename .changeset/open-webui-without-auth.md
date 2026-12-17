---
"@docker-doctor/cli": minor
---

`no-exposed-unauthenticated-service` now reports Open WebUI published on all interfaces with `WEBUI_AUTH` set to `false` or any other value Open WebUI does not read as `true`. Docker's Open WebUI guide for Model Runner uses that setting, which serves the admin UI with no login to anyone who can reach the port.

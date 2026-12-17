---
"@docker-doctor/cli": patch
---

The require-healthcheck help no longer suggests a curl probe. Slim images such as `node:22-slim` ship no curl, so that probe left the container unhealthy. The help now shows an exec-form Node probe and a `wget -q --spider` probe for Alpine.

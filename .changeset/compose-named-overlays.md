---
"@docker-doctor/cli": patch
---

A `compose.<env>.yaml` or `docker-compose.<env>.yml` file that extends a service of the base beside it is now judged merged over that base, as `docker compose -f compose.yaml -f compose.prod.yaml` runs it. A model, a restart policy or a limit set in the base no longer gets reported missing on the environment file, and a port the environment file publishes on a base service is judged with the image the base sets. A file that shares no service with the base is still judged alone.

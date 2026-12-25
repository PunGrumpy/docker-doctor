---
"@docker-doctor/cli": patch
---

A service whose `extends` names the Compose file it is written in, as in `extends: { file: compose.yaml, service: base }`, is now read together with that service. The settings it inherits were unknown before, so a port on a database was missed and a restart policy was asked for although the service had one.

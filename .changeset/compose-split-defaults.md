---
"@docker-doctor/cli": patch
---

A Compose port or volume whose default holds a colon, such as `${BIND:-127.0.0.1:8080}:80`, is split after the default is filled in, as Compose does. A loopback port written that way is no longer reported as exposed, and a Docker socket or a broad host path in such a default now is.

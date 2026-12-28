---
"@docker-doctor/cli": patch
---

A Compose port or volume whose default holds a colon, such as `${BIND:-127.0.0.1:8080}:80`, is split after its defaults are filled in, as Compose does. A loopback port written that way is no longer reported as exposed. A Docker socket or a broad host path in such a default now is, so a scan that passed can now fail. The `:ro` of an entry with a Windows path on both sides, such as `C:\data:C:\app:ro`, is read as well. An entry that also holds a variable without a default is read as before.

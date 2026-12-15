---
"@docker-doctor/cli": patch
---

The MCP gateway checks now read flags the way the gateway does. `--allow-unauthenticated=1` or `=True` on a published gateway is reported, the last occurrence of a flag wins, and flags passed in `entrypoint` count as well as those in `command`.

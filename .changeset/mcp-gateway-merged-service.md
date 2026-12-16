---
"@docker-doctor/cli": patch
---

`no-weakened-mcp-gateway` now judges the gateway as Compose merges a base file and its override. A protection the override turns off on the base's gateway image is reported in the override, and a `command` the override replaces no longer reports the base's flags. `DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS` is reported at its own line, in the file that sets it.

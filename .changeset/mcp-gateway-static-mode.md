---
"@docker-doctor/cli": patch
---

`no-docker-socket-mount` no longer tells an MCP gateway to use a read-only socket proxy, which cannot serve a gateway that starts MCP server containers. For a `docker/mcp-gateway` service the help names Docker's experimental static mode instead, where each MCP server runs as its own Compose service and the gateway needs no socket.

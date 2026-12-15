---
"@docker-doctor/cli": patch
---

`no-weakened-mcp-gateway` also reports a `docker/mcp-gateway` service whose `environment` sets `DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS` to `1` or `true`. The gateway's security model calls the variable a development and test opt-out: with it, remote MCP URLs may use plain HTTP and reach loopback, private and cloud metadata addresses.

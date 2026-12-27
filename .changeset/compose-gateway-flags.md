---
"@docker-doctor/cli": patch
---

`no-weakened-mcp-gateway` and `no-exposed-unauthenticated-service` read the flags of the MCP gateway as Compose passes them. `--verify-signatures=${VERIFY:-false}`, a flag in quotes inside a command string, a flag inside `sh -c`, and `DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS: ${ALLOW:-1}` had no finding.

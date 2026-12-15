---
"@docker-doctor/cli": minor
---

New Compose rule `no-weakened-mcp-gateway` reports a `docker/mcp-gateway` service whose `command` sets `--verify-signatures=false` or `--block-secrets=false`. Those flags turn off the gateway's signature check for `mcp/` images and its secret scanning of tool calls, which are both on by default.

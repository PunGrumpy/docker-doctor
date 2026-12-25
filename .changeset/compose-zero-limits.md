---
"@docker-doctor/cli": patch
---

`require-resource-limits` no longer takes a limit of zero for a limit. `mem_limit: "0"`, `0b`, `cpus: "0"`, `cpu_quota: -1` and `${MEM:-0}` leave the service without one, and the scan read any text there as a limit.

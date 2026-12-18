---
"@docker-doctor/cli": patch
---

`docker-doctor install` without `--agent` no longer shows the agent picker when `CI` is set, even on a terminal. It exits 1 and asks you to pass `--agent`, as it already did without a terminal, so a CI job that allocates a terminal no longer waits forever.

---
"@docker-doctor/cli": patch
---

The CLI now prints an error and exits 2 when it cannot write its output, such as `docker-doctor . --json > baseline.json` on a full disk. Before, it exited as if the report had been saved and left an empty or cut-off file.

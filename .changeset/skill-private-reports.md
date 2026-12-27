---
"@docker-doctor/cli": patch
---

The docker-doctor skill keeps its two reports in a directory of its own, so agents that work at the same time no longer overwrite each other's, and it says how to save the first report after an edit, with or without a commit to compare with.

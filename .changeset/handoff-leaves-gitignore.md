---
"@docker-doctor/cli": patch
---

The agent handoff no longer edits the project's `.gitignore`. `.docker-doctor/` already holds its own `.gitignore` that ignores everything in it, so the extra entry was redundant, and the edit also reached a `.gitignore` in a directory that is not a git repository.

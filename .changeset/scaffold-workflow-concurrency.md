---
"@docker-doctor/cli": patch
---

The GitHub Actions workflow that the interactive scan offers to add now has a concurrency group, so a new push to a pull request cancels the scan still running for the older push. Before, an older run that finished last could put its stale result in the sticky comment.

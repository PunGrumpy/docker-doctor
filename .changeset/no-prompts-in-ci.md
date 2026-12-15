---
"@docker-doctor/cli": patch
---

A scan no longer asks questions after the report when `CI` is set, even if the runner gives it a terminal. Before, such a job hung at "Add Docker Doctor to GitHub Actions?" until it timed out. `CI=0`, `CI=false` and an empty `CI` still ask.

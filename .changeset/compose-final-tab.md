---
"@docker-doctor/cli": patch
---

A Compose file whose last line holds only a tab is read. The scan refused it as a tab in the indentation, although Compose accepts the file and a newline behind the tab made it readable.

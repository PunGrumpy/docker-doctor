---
"@docker-doctor/cli": patch
---

A Compose file with several YAML documents separated by `---` no longer fails the scan. Each document is merged over the ones before it, as Compose loads the file, and each finding points at the line of the document that sets the value.

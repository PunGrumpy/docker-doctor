---
"@docker-doctor/cli": patch
---

An empty directory or `--config` value is now an error instead of a scan of something else, and an empty `--baseline` or `--agent` value says that it is empty. A mistyped rule or agent name gets a suggestion, `--baseline` reads a report saved by Windows PowerShell, and a name or a config that holds control characters or a line break can no longer write a line of its own in the messages.

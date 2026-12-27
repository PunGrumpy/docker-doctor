---
"@docker-doctor/cli": patch
---

An empty directory, `--config` or `--baseline` value is now an error instead of a scan of something else. A mistyped rule or agent name gets a suggestion, `--baseline` reads a report saved by Windows PowerShell, and control characters in a folder name or a config key no longer reach the output.

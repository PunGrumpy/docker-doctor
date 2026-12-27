---
"@docker-doctor/cli": patch
---

The code frame of `--verbose` now masks a reported secret in a Compose file however YAML writes it. It printed the value when the key was in quotes or behind `?`, when the value was on the next line, folded over lines, escaped or behind an alias, and when the `environment` was written as `{...}` or as JSON. It also printed a password that a `command` list gives on the line after its flag.

---
"@docker-doctor/cli": patch
---

A Compose file with several YAML documents separated by `---` no longer fails the scan. Each document is merged over the ones before it, as Compose loads the file, and each finding points at the line of the document that sets the value. A document that is not a mapping, such as the empty one a trailing `---` opens, is reported as a file that could not be parsed, as Compose refuses it.

The documents of a file, and a base file with its override, now merge as Compose merges them: `environment`, `labels` and the like by key in either list or mapping form, `command`, `entrypoint` and `healthcheck.test` replaced, and volumes, ports, secrets and configs kept one per target. A secret is still reported in the document that writes it, even when a later document replaces it. An override that replaces a Docker socket mount or an `--allow-unauthenticated` command is no longer reported for the base's value.

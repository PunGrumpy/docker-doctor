---
"@docker-doctor/cli": patch
---

`no-secrets-in-env` now reports a secret in the legacy `ENV KEY value` form when the value contains `=`, such as base64 ending in `=` or a URL with a query string. It reads the line as legacy when the first word has no `=`, the way BuildKit does.

---
"@docker-doctor/cli": patch
---

`no-plaintext-secrets` and `no-secrets-in-env` now report a literal secret in a nested interpolation default, such as `${A:-${B:-default}}`, and the output masks it. An alternative value, such as `${TAG+x-latest}`, is no longer read as a default.

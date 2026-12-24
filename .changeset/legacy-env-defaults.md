---
"@docker-doctor/cli": patch
---

The `--verbose` code frame hides a secret in the legacy `ENV KEY value` form that stands beside a variable, as in `ENV API_TOKEN ${A:-hunter2} b`. It printed the value, also behind `ONBUILD`.

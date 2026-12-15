---
"@docker-doctor/cli": patch
---

Output masking now hides a secret that starts with `/` again, such as a base64 `AWS_SECRET_ACCESS_KEY=/...`. An absolute path under a secret key is masked too, but `no-secrets-in-env` and `no-plaintext-secrets` still accept a path such as `GOOGLE_APPLICATION_CREDENTIALS=/run/secrets/key.json`.

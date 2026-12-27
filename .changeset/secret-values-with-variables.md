---
"@docker-doctor/cli": patch
---

`no-secrets-in-env` and `no-plaintext-secrets` judge the text that is left when the variables of a value are taken out. They now report a default inside a URL (`postgres://app:${PW:-hunter2}@db`), a literal beside a variable (`${PREFIX}hunter2`) and, in a Dockerfile, a variable that an `ARG` or `ENV` above sets to the secret. They no longer report `Bearer ${API_TOKEN}`, `admin:${PW}`, `${PW:-}` in quotes or a placeholder such as `<your-password>`. The `--verbose` code frame hides each value that they report, and the line it comes from.

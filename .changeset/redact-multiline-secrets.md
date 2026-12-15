---
"@docker-doctor/cli": patch
---

The verbose code frame now masks a secret whose value sits on a line below its key: a YAML block scalar such as `API_TOKEN: >-` under a secret key, and the word after a secret flag that ends a Dockerfile line with `\`, such as `--password \`. Before, the frame printed the line below the finding as written.

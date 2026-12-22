---
"@docker-doctor/cli": patch
---

A data file named like a Dockerfile is no longer scanned as one. A GitHub workflow called `dockerfile.yml` got `no-root-user` and `require-labels`, and a shell line such as `env API_TOKEN=... make image` in it was reported as an `ENV` secret. The scan now skips `.yml`, `.yaml`, `.json`, `.toml`, `.xml`, `.hcl`, `.patch`, `.diff`, `.rej`, `.snap` and `.vim` files whose first instruction is not `FROM` or `ARG`.

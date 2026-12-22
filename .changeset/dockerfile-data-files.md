---
"@docker-doctor/cli": patch
---

A document or a data file named like a Dockerfile is no longer scanned as one. A GitHub workflow called `dockerfile.yml` got `no-root-user` and `require-labels`, and a shell line such as `env API_TOKEN=... make image` in it was reported as an `ENV` secret. The scan now skips `.yml`, `.yaml`, `.json`, `.toml`, `.xml`, `.hcl`, `.ini`, `.cfg`, `.conf`, `.env`, `.log`, `.sql`, `.patch`, `.diff`, `.rej`, `.snap` and `.vim` files, and `.ps1`, `.bat`, `.cmd`, `.mk`, `.nix` and `.tf` source, whose first instruction is not `FROM` or `ARG`. A document such as `Dockerfile.md` that opens with a line like `FROM alpine` and goes on with more sentences than instructions is skipped too. A real Dockerfile called `Dockerfile.txt` with a misspelled keyword is not skipped, and the scan reports the line.

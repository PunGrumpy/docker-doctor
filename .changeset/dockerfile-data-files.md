---
"@docker-doctor/cli": patch
---

A data file or a script named like a Dockerfile is no longer scanned as one. A GitHub workflow called `dockerfile.yml` got `no-root-user` and `require-labels`, and a shell line such as `env API_TOKEN=... make image` in it was reported as an `ENV` secret. The scan now skips `.yml`, `.yaml`, `.json`, `.toml`, `.xml`, `.hcl`, `.ini`, `.cfg`, `.conf`, `.env`, `.log`, `.sql`, `.patch`, `.diff`, `.rej`, `.snap` and `.vim` files, and `.ps1`, `.bat`, `.cmd`, `.mk`, `.nix` and `.tf` source, whose first instruction is not `FROM` or `ARG`. A file that names a frontend image in a `# syntax` directive at its top is still scanned.

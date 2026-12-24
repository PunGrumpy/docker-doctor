---
"@docker-doctor/cli": patch
---

`no-unsafe-build-features` now reads the `build` of a Compose service. It reports `network: host`, and a `BUILDKIT_SYNTAX` under `args` that selects an untrusted BuildKit frontend. Before, both were reported only when a Dockerfile asked for them.

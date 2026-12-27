---
"@docker-doctor/cli": patch
---

`no-unsafe-build-features` now reads the `build` of a Compose service. It reports `network: host`, `privileged: true`, the entitlement `security.insecure`, and a `BUILDKIT_SYNTAX` under `args` that selects an untrusted BuildKit frontend. Before, only a Dockerfile that asks for such a thing had the finding.

---
"@docker-doctor/cli": patch
---

`order-layers` no longer warns when you copy only dependency manifests or lockfiles from `src/`, such as `COPY src/package.json src/package-lock.json ./`, before the install. Copying `src/` itself or any other file under it before the install is still reported.

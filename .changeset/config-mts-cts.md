---
"@docker-doctor/cli": patch
---

docker-doctor now finds `docker-doctor.config.mts` and `docker-doctor.config.cts` on its own, after `docker-doctor.config.ts`. A project whose package.json sets `"type": "commonjs"` can keep a TypeScript config with `export default` by naming it `docker-doctor.config.mts`.

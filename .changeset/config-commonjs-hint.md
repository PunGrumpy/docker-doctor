---
"@docker-doctor/cli": patch
---

A `docker-doctor.config.ts` or `.js` with `export default` in a package whose package.json sets `"type": "commonjs"` used to fail with only "Unexpected token 'export'". The error now says that the package.json makes Node.js read the file as CommonJS and names the file to rename it to, such as `docker-doctor.config.mts`.

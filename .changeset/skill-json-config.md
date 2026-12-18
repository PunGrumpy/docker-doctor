---
"@docker-doctor/cli": patch
---

The bundled docker-doctor skill now creates `docker-doctor.config.json` with a `$schema` key when a project has no config. It used to create `docker-doctor.config.ts`, which fails every scan in a project whose package.json sets `"type": "commonjs"`, as `npm init -y` does.

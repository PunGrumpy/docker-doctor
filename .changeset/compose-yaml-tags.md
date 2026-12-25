---
"@docker-doctor/cli": patch
---

The YAML tags `!!omap`, `!!pairs`, `!!set` and `!!binary` no longer hide a value of a Compose file. Compose reads `cap_add: !!omap [ALL]` as `cap_add: [ALL]` and `image: !!binary bmdpbng6bGF0ZXN0` as `image: nginx:latest`, and a file with them scored 100. A finding inside a list tagged `!!omap` or `!!pairs` could also end the scan with a TypeError. Text after `!!binary` that is not valid base64 is an error, as it is in Compose.

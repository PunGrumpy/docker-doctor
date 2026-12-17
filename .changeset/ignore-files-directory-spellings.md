---
"@docker-doctor/cli": patch
---

`ignore.files` now accepts the directory spellings `.dockerignore` accepts. `vendor`, `/vendor`, `/vendor/` and `**/examples` used to ignore nothing. They now ignore everything under that directory, and the scan no longer reads it. `examples/*` still covers only direct children.

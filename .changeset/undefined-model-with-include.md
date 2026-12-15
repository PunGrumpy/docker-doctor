---
"@docker-doctor/cli": patch
---

`undefined-model-reference` no longer reports a model when the Compose project has a top-level `include`. An included file may declare that model, and Docker Doctor does not read included files.

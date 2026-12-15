---
"@docker-doctor/cli": patch
---

`undefined-model-reference` no longer reports a model reference when the project has a top-level `include:`. The included files can declare that model, and the scan does not read them.

---
"@docker-doctor/cli": patch
---

`pin-model-version` now checks each model of a `provider` whose `model` option is a list, as in `model: [ai/gemma3, ai/smollm2]`.

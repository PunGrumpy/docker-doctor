---
"@docker-doctor/cli": patch
---

Compose model list entries containing variable interpolation are no longer reported as undefined when the project declares models. Literal references, including mapping keys, are still checked against the declared names.

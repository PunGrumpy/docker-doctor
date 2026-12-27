---
"@docker-doctor/cli": patch
---

`pin-service-image` now reports an unpinned `image` when an override takes the `build` of the service away with `!reset`. Compose then pulls that image and no longer builds it.

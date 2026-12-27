---
"@docker-doctor/cli": patch
---

`clean-package-cache` no longer reports `apk add --no-network`, which the official Alpine images run to keep the libraries they need. It downloads nothing that a cache could hold.

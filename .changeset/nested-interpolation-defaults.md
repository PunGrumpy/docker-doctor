---
"@docker-doctor/cli": patch
---

Compose rules now follow a nested interpolation default, such as `${A:-${B:-default}}`, to the value Compose uses when no variable is set. `no-plaintext-secrets` and `no-secrets-in-env` report a literal secret there and the output masks it, `pin-service-image` judges the image it gives, and `no-broad-bind-mount` judges the host path.

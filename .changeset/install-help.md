---
"@docker-doctor/cli": patch
---

`order-layers` no longer reports an install that only prints its help or its version, such as `npm ci --help`, `npm i -h` or `pip install --help`. `pip install --version` and `bun install --version` still count, because they install.

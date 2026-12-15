---
"@docker-doctor/cli": patch
---

`clean-package-cache` no longer reports an install whose `RUN` removes a directory above the cache, such as `apt-get install -y curl && rm -rf /var/lib/apt/*` or `apk add curl && rm -rf /var/cache/*`. The cache is gone from the layer either way.

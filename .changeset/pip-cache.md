---
"@docker-doctor/cli": patch
---

`clean-package-cache` reports a `pip install` without `--no-cache-dir`, as its page says. It is silent with `PIP_NO_CACHE_DIR`, with a cache mount for pip, with a pip configuration that this file does not show, and when the same `RUN` removes the cache with `rm`, `find … -delete` or `pip cache purge`.

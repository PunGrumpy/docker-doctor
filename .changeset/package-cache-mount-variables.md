---
"@docker-doctor/cli": patch
---

`clean-package-cache` fills in the variables of a cache mount, so `--mount=type=cache,target=$APT_LISTS` counts as one when an `ARG` sets the path.

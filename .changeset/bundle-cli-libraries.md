---
"@docker-doctor/cli": patch
---

The published CLI now bundles `commander` and `yaml`, as it already did `chalk`, and no longer lists them as runtime dependencies. A pinned version of `@docker-doctor/cli` now runs the same copy of these libraries every time, instead of the newest release that matched a version range on the day it was installed.

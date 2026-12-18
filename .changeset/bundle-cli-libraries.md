---
"@docker-doctor/cli": patch
---

The published CLI now bundles `commander`, `yaml` and `agent-install`, as it already did `chalk`, and has no runtime dependencies. A pinned version of `@docker-doctor/cli` now runs the same code every time, instead of the newest releases of these libraries that matched a version range on the day it was installed. The package now ships `THIRD-PARTY-LICENSES.md` with the licence of every library it bundles.

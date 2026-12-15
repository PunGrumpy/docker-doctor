---
"@docker-doctor/cli": patch
---

A Compose service that uses `extends` to inherit from another service in the same file is now judged with the settings it inherits. `require-restart-policy` and `require-resource-limits` no longer report a service whose base sets them, and a setting such as `privileged: true` on the base is reported on each service that extends it, at the base's line. A service that extends a service of another file is still judged as written.

---
"@docker-doctor/cli": patch
---

A Compose finding on a setting that a service inherits through `extends` now points at the line that sets it when both services write the same list, such as `cap_add`. With a `compose.override.yaml`, the finding is on the file that holds that line.

A setting that the override changes on a parent no longer reaches the services that extend the parent in `compose.yaml`, because Compose resolves `extends` in each file before it merges the two.

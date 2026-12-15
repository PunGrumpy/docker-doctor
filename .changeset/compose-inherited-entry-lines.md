---
"@docker-doctor/cli": patch
---

A Compose finding on a setting that a service inherits through `extends` now points at the line that sets it when both services write the same list, such as `cap_add`. With a `compose.override.yaml`, the finding is on the file that holds that line.

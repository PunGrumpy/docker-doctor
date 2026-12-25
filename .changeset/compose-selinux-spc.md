---
"@docker-doctor/cli": patch
---

`no-weakened-confinement` now reports `security_opt: [label=type:spc_t]`, which turns SELinux separation off as `label:disable` does.

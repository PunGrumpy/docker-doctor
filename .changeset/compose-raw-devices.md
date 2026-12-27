---
"@docker-doctor/cli": patch
---

`no-weakened-confinement` now reports `devices` and `device_cgroup_rules` entries that open the raw disks of the host, such as `/dev:/dev`, `/dev/sda` or `a *:* rwm`. A device with one purpose, such as `/dev/dri`, stays unreported.

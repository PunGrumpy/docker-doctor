---
"@docker-doctor/cli": patch
---

`no-broad-bind-mount` now reads a bind mount under `/home/<user>` or `/Users/<user>` like the same path under `~`. A project directory such as `/home/alice/projects/site` is no longer reported as a host system directory, `/home/alice` is reported as the whole home directory, and `/home/alice/.ssh` as a hidden directory under it.

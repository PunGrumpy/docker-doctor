---
"@docker-doctor/cli": patch
---

`no-root-user` reports `USER ContainerAdministrator`, the account of a Windows container that has full rights in it. `USER ContainerUser` is still fine.

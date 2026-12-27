---
"@docker-doctor/cli": patch
---

`prefer-copy-over-add` no longer reports `ADD rootfs.tb2 /`, `ADD rootfs.tar.* /` and other names of a tar archive that `ADD` unpacks and `COPY` does not.

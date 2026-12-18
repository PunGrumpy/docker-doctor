---
"@docker-doctor/cli": patch
---

no-broad-bind-mount now treats a Windows `C:\Users\<name>` bind mount like `/Users/<name>`. `C:\Users\alice` is reported as the whole home directory, `C:\Users\alice\.ssh` as a hidden directory under it, and `C:\Users` itself as a host system directory. The drive letter and `Users` match in any case. Other drive paths such as `D:\data\app` are still plain host paths, so scans of Windows Compose files can gain findings.

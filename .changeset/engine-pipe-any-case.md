---
"@docker-doctor/cli": patch
---

`no-docker-socket-mount` now recognizes the Windows engine pipe whatever the letter case of its name, and when a variable source is mounted on the pipe as its target. The pinning rules read the `TARGETVARIANT` and `BUILDVARIANT` build arguments as set and empty unless the Dockerfile declares a default for them, and skip a reference whose default leaves the name, a path segment or the digest empty.

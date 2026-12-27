---
"@docker-doctor/cli": patch
---

An `ignore.files` pattern with many wildcards, such as `*a*a*a*a*b`, no longer hangs the scan on a long file name. A wildcard now also matches a name with a line break in it.

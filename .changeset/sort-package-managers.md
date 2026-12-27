---
"@docker-doctor/cli": patch
---

Check the package lists of `apt`, `microdnf` and `dnf5` in `sort-multiline-args`, and no longer compare the value of an option, `$EXTRA_PACKAGES` or `$(cat packages.txt)` with the names of packages.

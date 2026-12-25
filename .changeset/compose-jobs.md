---
"@docker-doctor/cli": patch
---

The entries of the top-level `jobs` section are now checked like services, as each one runs in a container with the same settings. `require-restart-policy` and `require-resource-limits` leave jobs out. A file that holds only `jobs` now counts toward the score.

---
"@docker-doctor/cli": patch
---

A deeply nested Compose file no longer slows the scan down. The time to read a value grew with the square of its nesting depth, so a 100 KB file of twelve lists, each nested 4,000 levels deep, took 26 seconds to read. It now takes about one.

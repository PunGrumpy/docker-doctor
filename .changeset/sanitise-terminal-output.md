---
"@docker-doctor/cli": patch
---

The terminal report and its warnings now replace control and invisible characters in scanned file names, quoted Dockerfile lines and parser errors with a space, so a scanned repository can no longer send escape sequences to your terminal or CI log.

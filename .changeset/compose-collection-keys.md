---
"@docker-doctor/cli": patch
---

A Compose file with a mapping key that is itself a list or a mapping, such as `? [a, b]`, is now refused with the line and column, as `docker compose` refuses it. The scan used to accept the key and give it a name, and the time for that grew more than fourfold each time the key nested twice as deep. A 1 KB file of nested keys could stop the scan.

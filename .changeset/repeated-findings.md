---
"@docker-doctor/cli": patch
---

A risky value written twice on one line, such as `cap_add: [ALL, ALL]`, `ENV TOKEN=a TOKEN=b` or a second `--network=host` on a RUN, is reported once. The report held the same finding twice, and the score counted both.

---
"@docker-doctor/cli": patch
---

The scan merges many YAML documents of one Compose file in time linear in their number. It copied every service for each document. 2,000 documents after a file of 8,000 services took 6.6 seconds of processor time to read and now take 0.5.

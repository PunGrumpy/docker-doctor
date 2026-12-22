---
"@docker-doctor/cli": patch
---

A Dockerfile that opens many heredocs in one instruction is scanned in linear time. 150,000 of them, in a file of 900 KB, took 35 seconds and now take less than 2.

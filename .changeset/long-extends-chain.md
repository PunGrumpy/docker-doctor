---
"@docker-doctor/cli": patch
---

The Compose rules take time linear in the length of a chain of `extends` and of a list. 400 services that each extend the one before took 5.6 seconds of processor time and now take 0.2. A service with 6,000 mounts took 11.9 seconds and now takes 0.6.

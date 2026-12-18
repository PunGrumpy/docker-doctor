---
"@docker-doctor/cli": patch
---

A Compose file with one very large mapping now scans in time linear in its size. A file with 40,000 services took 612 seconds to scan and now takes 8.5 seconds, and a service with 20,000 environment keys went from 28 seconds to 1.4 seconds. A duplicate key is still rejected with the same error.

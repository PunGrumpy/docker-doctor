---
"@docker-doctor/cli": patch
---

A hostile Compose file scans much faster. A file nested 1000 levels deep took 14 seconds and now takes 2. A file of 8000 services with `depends_on` took 46 seconds and now takes 7. Finding fingerprints are unchanged.

---
"@docker-doctor/cli": patch
---

combine-apt-update-install no longer reports `apt-get update` when the same RUN runs `upgrade`, `dist-upgrade` or `full-upgrade` with apt or apt-get. An `apt-get update` alone, and an install in a later RUN, are still reported.

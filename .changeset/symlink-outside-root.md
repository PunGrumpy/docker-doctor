---
"@docker-doctor/cli": patch
---

The CLI no longer reads a Dockerfile or Compose file that is a symlink to a file outside the scanned directory. It reports the file as not analyzed with "links outside the scanned directory" and exits 2, as it does for a link to a device. A symlink to a file inside the scanned directory is still scanned.

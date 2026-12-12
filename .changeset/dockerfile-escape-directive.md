---
"@docker-doctor/cli": patch
---

Windows Dockerfiles that set `` # escape=` `` are now split into the right instructions, so a path ending in a backslash no longer swallows the next instruction and a line continued with a backtick is read in full.

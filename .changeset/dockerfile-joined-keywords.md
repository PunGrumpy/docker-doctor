---
"@docker-doctor/cli": patch
---

A Dockerfile fails the scan with exit code 2 when a backslash right behind a keyword joins it to the keyword of the next line. For `RUN\` above `USER node`, BuildKit reads one instruction, `RUNUSER`, and refuses the file. The scan read a `RUN` with the arguments `USER node` and gave the file a score.

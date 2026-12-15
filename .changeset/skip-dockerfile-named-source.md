---
"@docker-doctor/cli": patch
---

Program source named like a Dockerfile, such as `dockerfile.go` or `dockerfile.py`, is no longer scanned. A file with such a name is still scanned when its first instruction is a valid `FROM` or `ARG`, so a real `Dockerfile.go` keeps its findings.

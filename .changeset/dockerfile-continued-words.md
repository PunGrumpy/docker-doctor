---
"@docker-doctor/cli": patch
---

A word that a Dockerfile continues on the next line is read as one word, as BuildKit reads it. `USER ro\` followed by `ot` runs the container as root, and `FROM node:la\` followed by `test` pulls `node:latest`, but the scan put a space at the break and reported neither. The same break hid an `ENV` keyword, a secret's key, a provider token and a URL in `ADD`.

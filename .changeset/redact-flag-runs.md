---
"@docker-doctor/cli": patch
---

Masking secrets in a message or a code frame now takes time in line with the length of the text. A word made of many dashes, such as `--a--a--a`, took time that grew with the square of its length: 120,000 characters took seconds.

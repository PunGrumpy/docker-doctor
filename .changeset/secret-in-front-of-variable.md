---
"@docker-doctor/cli": patch
---

A literal in front of a variable counts as a secret when it has letters of both cases and a digit, as in `DB_PASSWORD=Hunter2Zq9Xw-${SUFFIX}`. A plain word there, as in `acme_${TOKEN}`, is a label.

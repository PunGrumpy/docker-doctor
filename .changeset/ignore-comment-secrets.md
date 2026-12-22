---
"@docker-doctor/cli": patch
---

The warning for an unknown rule name in an ignore comment now masks a secret that spans two of the names, such as `# docker-doctor-ignore no-root-user login --password value`. It masked each name alone, so it printed the value.

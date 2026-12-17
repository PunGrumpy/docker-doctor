---
"@docker-doctor/cli": minor
---

When a scan fails, the default terminal output now lists the findings that failed it, with file, line, severity and rule, up to 10 of them. With `--baseline` it lists only the new findings. A scan that passes prints the same output as before.

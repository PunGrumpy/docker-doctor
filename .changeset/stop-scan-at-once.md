---
"@docker-doctor/cli": patch
---

Ctrl-C now stops a scan at once. Before, it waited until the rules were done, which took 12 seconds in a project with 1,500 files. The same goes for the other signals that end a program, and for a long `--verbose` or `--json` report.

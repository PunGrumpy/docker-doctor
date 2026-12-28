---
"@docker-doctor/cli": patch
---

Ctrl-C now stops a scan at once. Before, it waited until the rules were done, which took 12 seconds in a project with 1,500 files. The same goes for the other signals that end a program, and for a long `--verbose` or `--json` report.

The files are now checked in a thread of their own. A small scan takes about 0.1 seconds longer for it, 0.30 against 0.20. A scan that runs out of memory now exits 1 with a message. With `node --permission`, the CLI now also needs `--allow-worker`.

Under Bun 1.3, a report that is read slowly, as in `| less`, no longer loses findings.

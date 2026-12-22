---
"@docker-doctor/cli": patch
---

A risky value written twice on one line, such as `cap_add: [ALL, ALL]`, `ENV TOKEN=a TOKEN=b` or a second `--network=host` on a RUN, is one finding in the terminal, in `--json` and in the score. It was two. `runDockerfileRules` and `runComposeRules` still return one for each time the value is written.

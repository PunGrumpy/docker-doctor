---
"@docker-doctor/cli": patch
---

A shell given a heredoc's descriptor as its script, such as `RUN 3<<EOF sh /dev/fd/3` or `RUN 3<<EOF bash -euo pipefail /dev/fd/3`, now has that body read as a script, as BuildKit runs it. Rules check its lines as shell commands. A heredoc on a descriptor that no shell reads as its script is still data.

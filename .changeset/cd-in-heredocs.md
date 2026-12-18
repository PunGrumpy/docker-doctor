---
"@docker-doctor/cli": patch
---

`avoid-run-cd` now reports a `cd` on its own line in a `RUN <<EOF` script and a `cd` after `then` or `do`, such as `RUN if [ -d /x ]; then cd /x; fi`. A heredoc that `cat` writes to a file is still data and stays unreported.

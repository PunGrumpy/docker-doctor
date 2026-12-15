---
"@docker-doctor/cli": patch
---

A heredoc now ends only on a line that is exactly its delimiter, as BuildKit reads it. `<<-EOF` still accepts a tab-indented `EOF`. Before, an indented `  EOF` inside the body ended it early, so the rest of the body was read as instructions and a `USER app` there hid a root image from `no-root-user`.

`use-pipefail` no longer reports a `|` inside a `RUN` heredoc run by another interpreter, such as a body that starts with `#!/usr/bin/env python3` or `RUN python3 <<EOF`. A pipe in the heredoc header is still reported.

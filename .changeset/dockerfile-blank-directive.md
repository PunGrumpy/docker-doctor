---
"@docker-doctor/cli": patch
---

A `# check=` or `# syntax=` line with only a space behind the `=` no longer ends the parser directives. BuildKit takes the space for the value and goes on to an `# escape` directive below it. The scan ignored that directive, so a file that continues its lines with a backtick lost every word after one, and a `USER root` split that way was not reported.

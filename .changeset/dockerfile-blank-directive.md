---
"@docker-doctor/cli": patch
---

A `# check=` or `# syntax=` line with only a space behind the `=` no longer ends the parser directives. BuildKit takes the space for the value and goes on to the directives below it. The scan ignored an `# escape` directive there, so a file that continues its lines with a backtick lost every word after one, and a `USER root` split that way was not reported. It also missed a `# syntax` directive that names an untrusted frontend below a `# check=` line, when each line ends in two carriage returns. A `# escape=` line with only a space behind the `=` is now an error, because BuildKit rejects the file.

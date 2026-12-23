---
"@docker-doctor/cli": patch
---

An indented `# escape` directive is read, as BuildKit reads it. The scan took the line for a comment, so a file that continues its lines with a backtick lost every word after one, and a `USER root` split that way was not reported. A comment that only looks like the directive, with a no-break space before the `=`, no longer turns it on.

---
"@docker-doctor/cli": patch
---

The `--verbose` code frame hides a split `ENV` or `ARG` secret below a line that ends in a backslash and is no instruction, such as a template line or the last line of a heredoc. With `{{ extra }} \` above `ENV DB_SEC\` and `RET=<value>`, it printed the value.

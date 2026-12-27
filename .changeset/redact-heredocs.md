---
"@docker-doctor/cli": patch
---

The code frame of `--verbose` now masks a password that goes over two lines of a heredoc. A heredoc was read line by line, so a value in quotes that close on the next line stayed visible from there on. In a file with an `# escape` directive that sets a backtick, so did a password below a line that ends in a backslash.

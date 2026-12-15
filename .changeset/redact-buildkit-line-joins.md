---
"@docker-doctor/cli": patch
---

The secret mask now joins Dockerfile lines the way BuildKit does. A backslash followed by spaces or tabs at the end of a line continues it, a comment or blank line inside a continuation no longer ends it, and a Dockerfile with `# escape=` set to a backtick continues lines on the backtick. Before, a `--verbose` code frame printed a `config set` token, or the word after a secret flag such as `--password \`, as written when it sat after one of these joins. A `#` comment inside a continuation is no longer masked as `***`. A quoted value that spans lines is masked with its line breaks kept, so the code frame stays lined up and a `config set` token in the same instruction is still masked.

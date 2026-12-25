---
"@docker-doctor/cli": patch
---

The error for a Compose file that YAML cannot read no longer quotes the file. YAML reads a password that starts with `|`, `>`, `*` or `!` as a block, an alias or a tag, and `PASSWORD: |<value>` put the value in the terminal, in `--json` and in the pull request comment. The message still names the problem with its line and column, and an unresolved alias now has them too.

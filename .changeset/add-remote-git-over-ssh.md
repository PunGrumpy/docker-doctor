---
"@docker-doctor/cli": patch
---

`no-add-remote` now also reports an `ADD` whose source starts with `git@`, such as `ADD git@github.com:org/repo.git /src`, when it has no `--checksum`. It already reported Git repositories added by an `https://` address. For a Git source the checksum is the commit SHA.

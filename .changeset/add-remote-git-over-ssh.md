---
"@docker-doctor/cli": patch
---

`no-add-remote` now also reports an `ADD` that clones a Git repository by its SSH address, such as `ADD git@github.com:org/repo.git /src`, when it has no `--checksum`. It already reported Git repositories added by an HTTPS address. For a Git source the checksum is the commit SHA.

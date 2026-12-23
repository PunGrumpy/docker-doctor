---
"@docker-doctor/cli": patch
---

A Dockerfile whose lines end in `\r\r\n` is scanned like any other. Converting a file to Windows line endings twice leaves that ending, and BuildKit builds the file, but the scan failed with "Unterminated heredoc" when it had a heredoc and did not read its `# escape` directive.

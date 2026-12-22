---
"@docker-doctor/cli": patch
---

A `COPY` or `ADD` whose paths are a JSON array opens no heredoc, even when a flag before the array holds `<<`. BuildKit builds such a file, and the scan refused it with "Unterminated heredoc".

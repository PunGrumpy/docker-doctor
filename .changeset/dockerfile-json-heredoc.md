---
"@docker-doctor/cli": patch
---

A `COPY` or `ADD` whose paths are a JSON array opens no heredoc, even when a flag before the array holds `<<`. BuildKit builds such a file, and the scan refused it with "Unterminated heredoc". A `CMD` or `ENTRYPOINT` with a byte order mark before or after its JSON array is now reported by `use-exec-form`, because Docker runs it through a shell.

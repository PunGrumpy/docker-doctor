---
"@docker-doctor/cli": patch
---

The scan treats the same characters as a blank as BuildKit does. A byte order mark in the middle of a Dockerfile is text, U+0085 does not end a keyword, and only a tab, a space or a carriage return may stand between `<<` and its delimiter. With any other blank there, `<<` opens no heredoc, and the scan no longer takes a `USER root` below it for heredoc text.

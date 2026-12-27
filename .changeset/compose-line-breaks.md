---
"@docker-doctor/cli": patch
---

A Compose file is read with the line breaks that Compose knows. A comment that ended in a lone carriage return, or in the characters U+0085, U+2028 or U+2029, hid the setting after it: Compose ran the service with `privileged: true` and the report said 100. A byte order mark in front of an indented first line no longer makes the file unreadable. The message about a mistake in the YAML names its line also when the text it quotes goes on in the next one.

---
"@docker-doctor/cli": patch
---

Refuse a Compose file in which a comment above a value hides the settings below it. With `command:` in one line, the comment `#- foo` right below it and `|` in the next line, docker-doctor took `privileged: true` for a part of the command and scored the file 100, and Compose ran a privileged container. An ordinary comment at the start of a line did the same behind an empty line. docker-doctor now stops at such a comment and names its line. It reads the file when the comment stands further right than the key above it.

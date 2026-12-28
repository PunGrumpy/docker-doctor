---
"@docker-doctor/cli": patch
---

A finding in a `dockerfile_inline` written in quotes or folded with `>` no longer names a line of that text as if it were a line of the Compose file. The warning about such a text that cannot be read says that it counts from the first line of the text.

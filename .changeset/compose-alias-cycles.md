---
"@docker-doctor/cli": patch
---

A Compose file with an alias to a value that contains it, such as `command: &a [echo, *a]`, is now refused with the line and column, as `docker compose` refuses it. The scan used to accept it, and it stopped with a TypeError and no report when such a value sat in a list that a second document or an `extends` also set.

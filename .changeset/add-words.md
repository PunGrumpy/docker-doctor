---
"@docker-doctor/cli": patch
---

`no-add-remote` reads the words of `ADD` as BuildKit does. It now reports a URL that an `ENV` or a parent stage gives to a variable, and a `--checksum` whose variable is empty, because BuildKit then verifies nothing. It also reports a URL that an escape character or quotes hide in part.

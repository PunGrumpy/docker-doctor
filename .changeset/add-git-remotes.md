---
"@docker-doctor/cli": patch
---

`no-add-remote` knows every Git source that Docker clones. It now also reports `ssh://` and `git://` URLs, an address with another user name than `git`, such as `deploy@host:team/app.git`, and a scheme in capital letters.

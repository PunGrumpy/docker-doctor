---
"@docker-doctor/cli": patch
---

The `--verbose` code frame hides an `ENV` or `ARG` secret that a line break splits inside a quoted header or a URL, as in `ENV HEADER="Cookie: a=b; tok\` with `en=<value>"` on the next line. The mask of the header took the line break along, and the next line showed the value.

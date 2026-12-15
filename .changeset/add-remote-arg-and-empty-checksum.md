---
"@docker-doctor/cli": patch
---

`no-add-remote` now judges a source written as a build argument on its default, so `ADD ${URL} /c/` after `ARG URL=https://…` in the same stage is reported, and the finding names the URL. An empty `--checksum=` no longer counts as verified.

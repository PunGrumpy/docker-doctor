---
"@docker-doctor/cli": patch
---

`no-root-user` reads `USER` as BuildKit does. It now reports root in quotes, as `00` or `:1000`, and behind an `ARG`, an `ENV` or a fallback such as `${APP_USER:-root}`. A variable that nothing in the Dockerfile declares is an empty user, which Docker runs as root, so it is reported too. A user from an `ARG` with no default is not, because the build may pass it.

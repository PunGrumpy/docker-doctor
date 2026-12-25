---
"@docker-doctor/cli": patch
---

`no-root-user` reads `USER` as BuildKit does. It now reports root in quotes, as `00` or `:1000`, and behind an `ARG`, an `ENV` or a fallback such as `${APP_USER:-root}`. A variable that the Dockerfile declares out of reach, such as above the first `FROM`, is an empty user, which Docker runs as root, so it is reported too. A user from an `ARG` with no default is not, because the build may pass it, and neither is one that no line declares, because the base image may set it.

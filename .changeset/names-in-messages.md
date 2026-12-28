---
"@docker-doctor/cli": patch
---

A message now prints an image name such as `acme/auth:latest` in full, where it printed `acme/auth:***`. It does so when the tag is `latest` or missing, no part of the name reads as random, and no secret-like name stands over it, such as that of its variable, its service or its build context. In `$REG/auth:latest` the value of `REG` stays hidden. A message now also hides an image, a download or a user that a Dockerfile builds from a variable with a secret-like name, also when the variable comes from an `ONBUILD`, another stage or the `args` of a Compose build.

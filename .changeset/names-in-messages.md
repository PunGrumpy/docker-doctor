---
"@docker-doctor/cli": patch
---

A message shows the name that its finding is about in more places where it printed `***`: an image with a path and a release, such as `acme/auth:latest` or `acme/auth:22-bookworm`, a secret mount, and a file or path. A tag that names no release still prints `***`, as in `acme/auth:main`. It also hides a value under the name of a secret in more places: one word as the image of a build context named `DB_PASSWORD`, a text such as `pwd <value>`, and an image, a download or a user that a Dockerfile builds from a variable with such a name, also when it comes from an `ONBUILD`, another stage or the `args` of a Compose build.

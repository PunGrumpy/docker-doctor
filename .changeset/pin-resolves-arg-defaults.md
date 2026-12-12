---
"@docker-doctor/cli": patch
---

`pin-image-version` and `prefer-slim-base` now judge a `FROM` image by the default of the build argument it uses, so `ARG CODE_VERSION=latest` followed by `FROM node:${CODE_VERSION}` is reported as the `latest` tag. A `${TAG:-word}` fallback counts too, and a build argument with no default is still skipped.

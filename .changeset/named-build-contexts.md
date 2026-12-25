---
"@docker-doctor/cli": patch
---

`pin-image-version` and `no-root-user` know that `additional_contexts` in a Compose file can put the image of another service, or an image that you pin there, in the place of a `FROM base`. Such a base has no tag to pin, and its user is that of the other image. This holds for a `dockerfile_inline` and for a base that a build argument names. A `FROM base` in a Dockerfile of its own is still reported, since a build without Compose pulls it.

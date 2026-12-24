---
"@docker-doctor/cli": patch
---

`pin-image-version` and `no-root-user` know that `additional_contexts` in a Compose file can put the image of another service, or an image that you pin there, in the place of a `FROM base`. Such a base has no tag to pin in the Dockerfile, and its user is that of the other image.

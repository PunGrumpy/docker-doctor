---
"@docker-doctor/cli": patch
---

`pin-service-image` now judges two more images that a Compose file names: the source of a volume with `type: image`, and an image under `build.additional_contexts` such as `docker-image://node:latest`. Such a context replaces a base image that the Dockerfile pins, and nothing reported it.

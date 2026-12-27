---
"@docker-doctor/cli": patch
---

A Dockerfile is now also judged the way the services of your Compose files build it. `no-root-user`, `pin-image-version` and `no-add-remote` read `build.args` and `build.target`, so a target that runs as root, or an argument that selects `latest`, is reported at its line in the Dockerfile. The message names the service. An argument that names an image of the same project is left alone, because that image has no tag to pin.

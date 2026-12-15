---
"@docker-doctor/cli": minor
---

`no-broad-bind-mount` now reports a named volume that bind-mounts a broad host path, such as `driver_opts: { type: none, o: bind, device: / }`. The finding is at the volume's `device` line, once, and only when a service mounts the volume.

The rule now also judges `compose.yaml` merged with `compose.override.yaml`, so a mount the override removes with `!reset` or replaces with `!override` is no longer reported.

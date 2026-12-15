---
"@docker-doctor/cli": patch
---

`no-exposed-unauthenticated-service`, `no-privileged-service`, `no-weakened-confinement`, `no-host-namespaces` and `no-docker-socket-mount` now judge the service Compose runs from `compose.yaml` merged with `compose.override.yaml`. A port the override publishes for an image the base sets is now reported, and a value the override removes with `!reset` or replaces with `!override` is no longer reported. Each finding is reported on the file that last set the value.

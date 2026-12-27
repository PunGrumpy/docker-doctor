---
"@docker-doctor/cli": patch
---

`no-root-user` no longer reports a `FROM scratch` image without `CMD` or `ENTRYPOINT`, which only holds files. It still does when a Compose service may start the image with a `command` or an `entrypoint`. A service whose settings or image the scan cannot trace counts as one that may.

`require-healthcheck` reads only the stages the final image is built from, so a `HEALTHCHECK` in a discarded stage no longer hides a missing one.

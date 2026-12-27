---
"@docker-doctor/cli": patch
---

`require-healthcheck` reads only the stages the final image is built from, so a `HEALTHCHECK` in a discarded stage no longer hides a missing one. `no-root-user` no longer reports a `FROM scratch` image without `CMD` or `ENTRYPOINT`, which only holds files.

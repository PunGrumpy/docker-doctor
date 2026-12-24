---
"@docker-doctor/cli": patch
---

`pin-image-version` reports a `RUN --mount` whose `from=` names an image with the `latest` tag, as it does for `COPY --from`. It also reads both behind `ONBUILD`.

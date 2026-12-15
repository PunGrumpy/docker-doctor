---
"@docker-doctor/cli": patch
---

`pin-image-version` now also reports a `COPY --from` that names an image with the `latest` tag, such as `COPY --from=ghcr.io/astral-sh/uv:latest /uv /bin/`. The files it copies change whenever the tag moves. A source with no tag is not reported, because it may be a build stage or a named build context.

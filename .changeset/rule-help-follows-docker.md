---
"@docker-doctor/cli": patch
---

The help for `no-secrets-in-env` now points to a build secret mounted with `RUN --mount=type=secret`, or a secret supplied when the container starts, instead of build arguments. The help for `no-add-remote` now asks for `ADD --checksum` and no longer suggests downloading with `RUN curl` or `RUN wget`, and its finding now says that the download is unverified instead of pointing at image size.

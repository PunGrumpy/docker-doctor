---
"@docker-doctor/cli": patch
---

`no-secrets-in-env`, `no-add-remote` and `no-unsafe-build-features` now check `ONBUILD` triggers, so `ONBUILD ENV API_TOKEN=...`, `ONBUILD ADD https://...` and `ONBUILD RUN --network=host ...` are reported on the `ONBUILD` line. The image stores each trigger and every child build runs it. Rules about the image itself, such as `no-root-user`, still ignore triggers.

`no-add-remote` now checks every `ADD` source, not only the first, so `ADD ./local.txt https://example.com/tool.tgz /opt/` is reported when it has no `--checksum`.

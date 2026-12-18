---
"@docker-doctor/cli": minor
---

The Compose rules now read the `.env` file beside a Compose file and use its values for `${VAR}` interpolation, as `docker compose` does. `image: nginx:${NGINX_TAG:-latest}` with `NGINX_TAG=1.27-alpine` in `.env` is no longer reported as `latest`, and a port whose host address `.env` sets to `0.0.0.0` is now judged as published on all interfaces. A variable `.env` does not set keeps its default. A variable whose name or value looks secret, such as `DB_PASSWORD` or a URL with a password, is not substituted, so no finding can show its value. A finding may quote any other substituted value, as it would quote the same text written in the Compose file. `no-plaintext-secrets` still reads the file as written, so `${DB_PASSWORD}` is not a finding. A `.env` that links outside the scanned directory, is not a regular file or does not parse is skipped with a warning.

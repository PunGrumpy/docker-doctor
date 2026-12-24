---
"@docker-doctor/cli": patch
---

`absolute-workdir` reads quotes around a part of the path, so `WORKDIR "${APP_HOME}"/data` has no finding, and it reads variables: `WORKDIR ${APP_DIR:-app}` and `ENV APP_DIR=app` with `WORKDIR $APP_DIR` have one.

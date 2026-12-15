---
"@docker-doctor/cli": patch
---

`clean-package-cache` no longer reports a package install in a build stage that the final image does not build on, because the layers of that stage are thrown away. The final stage and the stages it builds `FROM` are still checked.

`clean-package-cache`, `avoid-dev-dependencies` and `prefer-slim-base` now recognise a parent stage chosen by a build argument default, such as `ARG BASE=base` with `FROM ${BASE}`. They check that stage too, and `avoid-dev-dependencies` applies the `NODE_ENV` and npm settings the final stage inherits from it.

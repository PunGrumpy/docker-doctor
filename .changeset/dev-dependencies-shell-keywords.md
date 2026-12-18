---
"@docker-doctor/cli": patch
---

avoid-dev-dependencies now reads an install that follows a shell keyword such as `then`, `else` or `do`, so `RUN if [ "$BUILD" = 1 ]; then npm ci; else npm ci --omit=dev; fi` is reported, as one branch installs devDependencies.

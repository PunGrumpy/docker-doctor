---
"@docker-doctor/cli": patch
---

avoid-dev-dependencies now reads an install that follows a shell keyword such as `then`, `else`, `do`, `{` or `!`, so `RUN if [ -f package-lock.json ]; then npm ci; fi` in a shipped stage is reported, as `RUN npm ci` is.

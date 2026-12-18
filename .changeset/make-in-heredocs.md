---
"@docker-doctor/cli": patch
---

`use-multi-stage` now sees `make` and `cmake` on their own line in a `RUN <<EOF` script and after `then` or `do`, so a single-stage build written that way is reported like `RUN ./configure && make`. `RUN apk add make` still is not.

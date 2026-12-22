---
"@docker-doctor/cli": patch
---

`order-layers` and `use-multi-stage` no longer take a command that a `RUN` only prints for one that it runs. `RUN echo "Run npm install first"` after `COPY . .` had an `order-layers` finding.

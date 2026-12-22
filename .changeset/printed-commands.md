---
"@docker-doctor/cli": patch
---

`order-layers` and `use-multi-stage` no longer take a command that a `RUN` only prints for one that it runs. `RUN echo "Run npm install first"` after `COPY . .` had an `order-layers` finding. A `RUN` that hands the text to a file or another command is read as before, and so is one with a quote that the rules cannot follow.

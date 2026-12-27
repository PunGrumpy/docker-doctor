---
"@docker-doctor/cli": patch
---

`order-layers` and `use-multi-stage` no longer take a command that a `RUN` only prints for one that it runs. `RUN echo "Run npm install first"` after `COPY . .` had an `order-layers` finding. A `RUN` counts as printing only when nothing in it can run the text: `echo` and `printf` beside tests and `exit`, without a variable, a pipe, a file, a substitution, a group or an `if`. Any other `RUN` is read as before.

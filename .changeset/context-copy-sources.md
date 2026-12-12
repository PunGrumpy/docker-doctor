---
"@docker-doctor/cli": patch
---

COPY and ADD context sources are now read with the same parser in both shell and JSON forms. The layer-ordering and .dockerignore rules now handle quoted paths, flags, multiple sources and stage copies, and no longer read heredoc body text as context sources. `parseDockerfile` returns an optional `heredocHeader` for instructions with heredocs while keeping `args` unchanged.

---
"@docker-doctor/cli": patch
---

A flag of a Dockerfile instruction now ends where BuildKit ends it when it holds a letter such as `à` or `Р`, or some emoji. BuildKit reads flags byte by byte and takes a byte inside these letters for a blank, so `RUN --mount=type=cache,target=/tmp/à--network=host make` turns the network of the host on. `no-unsafe-build-features` did not see the second flag. In a `COPY`, such a letter could also make the scan take the text behind it for a heredoc and skip the lines below, a `USER root` included.

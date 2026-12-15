---
"@docker-doctor/cli": patch
---

`prefer-copy-over-add` no longer reports an `ADD` source that starts or ends with a variable, such as `ADD ${JAR_URL} /app.jar`. The value may be a URL, which `COPY` rejects, or a tar archive, which `COPY` does not extract.

---
"@docker-doctor/cli": patch
---

`prefer-copy-over-add` no longer reports an `ADD` source that starts or ends with a variable, such as `ADD ${JAR_URL} /app.jar`. The value may be a URL, which `COPY` rejects, or a tar archive, which `COPY` does not extract.

`no-add-remote` no longer reports a Git source whose URL pins the commit, as `.git#<full commit>` or `.git?checksum=<commit>` does. A tag, a branch or a short commit after `#` is still reported.

`no-add-remote` no longer reads the body of `ADD <<EOF /file` as sources, so a URL in the text is not reported as a download.

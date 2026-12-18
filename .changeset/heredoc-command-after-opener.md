---
"@docker-doctor/cli": patch
---

A heredoc whose command follows the opener, such as `RUN <<EOF cat > notes.txt`, is now read as data for that command, as BuildKit runs it. Rules no longer check its body lines as shell commands. The same holds for a shell given `-c`, as in `RUN <<EOF sh -c 'cat > notes.txt'`, which runs its argument and reads the heredoc on stdin. `RUN <<EOF`, `RUN <<EOF sh`, `RUN <<EOF bash -e` and a shell started through `env` or `exec`, as in `RUN <<EOF env sh`, are still read as scripts.

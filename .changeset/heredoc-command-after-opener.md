---
"@docker-doctor/cli": patch
---

A heredoc whose command follows the opener, such as `RUN <<EOF cat > notes.txt`, is now read as data for that command, as BuildKit runs it. Rules no longer check its body lines as shell commands. `RUN <<EOF`, `RUN <<EOF sh`, `RUN <<EOF bash -e` and a shell started through `env` or `exec`, as in `RUN <<EOF env sh`, are still read as scripts, and so is a heredoc that a shell is given as its script on a descriptor, as in `RUN 3<<EOF sh /dev/fd/3`.

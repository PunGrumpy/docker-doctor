---
"@docker-doctor/cli": patch
---

A heredoc whose command shows it is data is no longer read as a script. That covers a command after the opener that names no shell, such as `RUN <<EOF cat > notes.txt` or `RUN <<EOF python3`, a shell given `-c`, as in `RUN <<EOF sh -c 'cat > notes.txt'` or `RUN sh -ec 'cat' <<EOF`, and an opener with no command of its own, as in `RUN <<EOF | sh`, whose body never runs. A shell anywhere in the command after the opener still reads the body as a script, as in `RUN <<EOF env sh`, `RUN <<EOF timeout 5 sh` or `RUN <<EOF bash -euo pipefail`.

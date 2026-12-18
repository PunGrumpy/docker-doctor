---
"@docker-doctor/cli": patch
---

A heredoc whose command follows the opener, such as `RUN <<EOF cat > notes.txt`, is now read as data for that command, as BuildKit runs it. Rules no longer check its body lines as shell commands. `RUN <<EOF`, `RUN <<EOF sh` and `RUN <<EOF bash -e` are still read as scripts.

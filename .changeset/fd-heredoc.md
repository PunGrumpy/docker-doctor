---
"@docker-doctor/cli": patch
---

A heredoc on a file descriptor, such as `RUN 3<<EOF python3 /dev/fd/3`, now opens a heredoc as it does in BuildKit. Its body no longer reads as Dockerfile instructions, so a Python `from pathlib import Path` line no longer reports a base image, and later findings keep their lines. A word with another `<` after the delimiter, such as `$(( 1 << 2<3 ))`, opens no heredoc, so it no longer fails the scan. A RUN whose whole command is one heredoc on a descriptor, such as `RUN 3<<EOF`, now has its body read as a script, as BuildKit runs it.

---
"@docker-doctor/cli": patch
---

use-pipefail, clean-package-cache, combine-apt-update-install and avoid-run-cd now read a heredoc body only when a shell runs it. Text that `cat` or `tee` writes to a file, such as a message that names `apt-get install` or holds a `|`, is no longer reported. An apostrophe in a comment of a heredoc script no longer hides the lines after it, so a cleanup there counts and a pipe there is reported.

---
"@docker-doctor/cli": patch
---

Messages, hints and the reasons of ignore comments now hide a text from your files when it can hold a password, so `--json`, the pull request comment and the agent prompt no longer show it. The code frame of `docker-doctor --verbose` hides more spellings too: a Compose list entry that ends in a colon, a value on the lines below its key, a second word of a password, and a value in a comment, a `RUN` or a heredoc. An ignore comment that repeats itself thousands of times no longer stops the scan.

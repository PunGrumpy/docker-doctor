---
"@docker-doctor/cli": patch
---

The rules read a heredoc script to its real end. A line such as `  EOF`, with blanks that keep it from closing the heredoc, ended the script for the rules, so an `apt-get install` below it was not checked by `clean-package-cache`, and `combine-apt-update-install` reported an install it did not see.

---
"@docker-doctor/cli": patch
---

The rules read a heredoc script whose opener is split over two lines. After `RUN <<\` with `EOF` on the next line, the rules took that `EOF` for the end of the script, so an `apt-get install` in it was not checked by `clean-package-cache`.

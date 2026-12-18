---
"@docker-doctor/cli": patch
---

avoid-dev-dependencies now reads the body of a `RUN <<EOF` heredoc that a shell runs, so an `npm ci` on one of its lines is reported. An `export NODE_ENV=production` on an earlier line still counts. A body that a command such as `cat` writes to a file is data and is not read.

---
"@docker-doctor/cli": patch
---

The credentials in a file that a Dockerfile writes with `echo`, `printf` or a heredoc are now masked in messages and in the code frame of `--verbose`. This covers JSON such as `~/.docker/config.json` (`"auth": "<value>"`), `key = value` lines such as `~/.aws/credentials`, XML such as Maven's `settings.xml` (`<password>` with or without attributes, also as CDATA), `~/.netrc` and private keys. A `\n` inside a string counts as a line break, so `printf "user: me\npassword: <value>\n"` is masked too.

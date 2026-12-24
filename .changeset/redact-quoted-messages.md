---
"@docker-doctor/cli": patch
---

A finding that quotes a command now masks a password in it even when the password stands in quotes. The quotes that the message puts around the command paired with those of the command, so `RUN echo root:'<value>' | chpasswd && npm install` below a `COPY . .` put the password in the terminal, in `--json` and in the pull request comment. This concerns `order-layers`, `avoid-dev-dependencies` and `prefer-copy-over-add`.

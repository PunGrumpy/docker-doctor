---
"@docker-doctor/cli": patch
---

The `--verbose` code frame reads the text of `dockerfile_inline` as a Dockerfile. It printed the end of a secret there when `env` or `arg` stood in small letters and the value held a `;` or `&`, and when the Dockerfile sets a backtick as its escape character.

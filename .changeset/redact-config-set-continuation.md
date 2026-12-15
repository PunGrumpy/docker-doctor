---
"@docker-doctor/cli": patch
---

The `config set` mask now also covers a token after a `--` that ends the options, such as `npm config set _authToken -- <token>`, and a token on the line after a backslash continuation. A `--verbose` code frame no longer prints such a token on the line after `npm config set \`.

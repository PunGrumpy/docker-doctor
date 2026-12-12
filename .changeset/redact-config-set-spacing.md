---
"@docker-doctor/cli": patch
---

The `config set` mask now also covers a token after any spacing between `config` and `set`, and a key that follows a flag with a value, such as `npm config set --location project //registry.npmjs.org/:_authToken <token>`.

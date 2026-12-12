---
"@docker-doctor/cli": patch
---

A token passed to `npm config set`, `yarn config set` or `pnpm config set` with a space, such as `npm config set //registry.npmjs.org/:_authToken <token>`, is now masked in messages, JSON output and PR comments, with any spacing between `config` and `set` and after flags such as `--location project`. npm access tokens (`npm_` followed by 36 letters or digits) are now recognized under any key, so the secrets rules report them and the output masks them.

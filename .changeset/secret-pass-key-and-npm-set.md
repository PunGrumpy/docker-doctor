---
"@docker-doctor/cli": patch
---

The secrets rules now report a key that ends in `_PASS`, such as `SMTP_PASS` or `DB_PASS`, and its value is masked when a finding quotes the line. The token in `npm set <key> <token>` and `pnpm set <key> <token>` is now masked too, as it already was for `npm config set`.

---
"@docker-doctor/cli": patch
---

A Compose finding on a key pulled in with a merge key (`<<: *anchor`) now points at the `<<` line of the service that merges it. It gets a code frame and a PR link, and an ignore comment on that line covers it.

`no-plaintext-secrets` now reports a Compose value that starts with `$$`, such as `DB_PASSWORD: "$$FAKE123"`. Compose reads `$$` as one literal `$`, so the value is plain text and not a variable.

`require-restart-policy` now reports a service whose `restart` is empty or is a variable with no default, such as `${RESTART}`. Compose applies no restart policy in those cases.

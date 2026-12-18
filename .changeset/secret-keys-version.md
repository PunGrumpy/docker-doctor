---
"@docker-doctor/cli": patch
---

The secrets rules no longer report a key with the word `version` in it, such as `ARG DOCKER_CREDENTIAL_GCR_VERSION=2.1.22` or `ENV TOKEN_VERSION=2`. Docker's SecretsUsedInArgOrEnv build check skips these keys too. A provider token under such a key is still reported.

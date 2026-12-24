---
"@docker-doctor/cli": patch
---

`no-secrets-in-env` and `no-plaintext-secrets` know the tokens of Stripe, GitLab, Slack and Google by their shape, so `ENV STRIPE_KEY=sk_live_...` is reported and masked.

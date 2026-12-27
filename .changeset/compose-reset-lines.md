---
"@docker-doctor/cli": patch
---

A finding about a setting that a service merges through `<<` has a line when the service also carries a `!reset` for that setting. Compose keeps the merged value there. The report named the file only, so no code frame showed the setting and no ignore comment above it could silence the finding.

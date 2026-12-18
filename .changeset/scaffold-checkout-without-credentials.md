---
"@docker-doctor/cli": patch
---

The GitHub Actions workflow that the post-scan prompt adds now sets `persist-credentials: false` on `actions/checkout`. The job token no longer stays in the git config while the scan runs code fetched at run time.

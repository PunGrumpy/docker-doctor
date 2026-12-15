---
"@docker-doctor/cli": patch
---

`sort-multiline-args` now reports only a package list that itself spans lines. Before, `apt-get install -y git curl \` followed by `&& rm ...` was reported although both packages are on one line.

It also compares package names without their version, so `python3=3.11.*` before `python3-pip=23.*` counts as sorted.

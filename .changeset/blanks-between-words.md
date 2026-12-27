---
"@docker-doctor/cli": patch
---

`order-layers`, `use-multi-stage` and `sort-multiline-args` find a command with more than one blank, or a tab, between its words. `RUN npm  install` after `COPY . .` had no finding. `sort-multiline-args` also reads a list behind options that take no value of their own, as in `yum -y install` or `apk --no-cache add`.

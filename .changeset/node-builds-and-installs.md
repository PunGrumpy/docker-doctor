---
"@docker-doctor/cli": patch
---

`order-layers` finds `npm --no-audit ci`, `npm clean-install` and `pnpm i`, and no longer reports an install from a local store, such as `pnpm install --offline` behind `pnpm fetch` or `pip install --no-index`. `use-multi-stage` finds `yarn run build` and `pnpm build`, and no longer takes `npm run build-info` or `make --version` for a build.

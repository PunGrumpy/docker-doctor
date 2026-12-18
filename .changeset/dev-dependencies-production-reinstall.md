---
"@docker-doctor/cli": patch
---

avoid-dev-dependencies no longer reports a RUN such as `npm ci && npm run build && npm ci --omit=dev`, whose last install leaves only production dependencies in the layer. npm and Yarn 1 remove what a production install omits, so `npm ci --omit=dev`, `npm install --omit=dev` and `yarn install --production` after a full install now count like `npm prune --omit=dev`. Only spellings a real build showed to prune count: for npm `--omit=dev`, `--production`, `--prod`, `--only=prod` and `NODE_ENV=production`, and for Yarn `--production`, `--prod` and `NODE_ENV=production`. The reinstall counts only when it surely runs in the same directory, so a `cd`, a subshell, `||`, an `if`, or an option such as `--prefix`, `--cwd`, `--workspace` or `--dry-run` leaves the install reported. A full install after the reinstall, or one in an earlier RUN, is still reported.

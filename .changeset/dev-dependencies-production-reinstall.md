---
"@docker-doctor/cli": patch
---

avoid-dev-dependencies no longer reports a RUN such as `npm ci && npm run build && npm ci --omit=dev`, whose last install leaves only production dependencies in the layer. npm and Yarn remove what a production install omits, so `npm ci --omit=dev`, `npm install --omit=dev` and `yarn install --production` after a full install now count like `npm prune --omit=dev`. A full install after them, or one in an earlier RUN, is still reported.

---
"@docker-doctor/cli": patch
---

`avoid-dev-dependencies` reads the commands of a `RUN`. It now finds `RUN ["npm", "ci"]`, `sh -c "npm ci"`, `npm clean-install`, `npm --prefix /app ci` and an install whose output goes to a file. An install is no longer reported when a second install without devDependencies or an `rm -rf node_modules` follows in the same `RUN`, after `npm config set omit dev`, under `ENV NODE_ENV=${NODE_ENV:-production}`, or with `pnpm install --prod=true`.

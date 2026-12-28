---
"@docker-doctor/cli": patch
---

`order-layers` and `use-multi-stage` read each command in `sh -c "…"`, in `su -c "…"` and in a heredoc as they read it on its own. So `sh -c 'pip install . || true'` behind an earlier install, `sh -c "npm ci --help"` and `env -S "echo npm ci"` are no longer reported. An install in a heredoc that a line with `--offline` or `--help` hid is now reported.

`RUN env -a NAME npm ci` is read as the `npm ci` that it runs. A scan that passed can now fail.

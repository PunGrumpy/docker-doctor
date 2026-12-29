---
"@docker-doctor/cli": patch
---

`order-layers` and `use-multi-stage` read each command in `sh -c "…"`, in `su -c "…"` and in a heredoc as they read it on its own. A line of a heredoc that only prints, such as `echo npm ci`, is still reported. So `sh -c 'pip install . || true'` behind an earlier install, `sh -c "npm ci --help"` and `env -S "echo npm ci"` are no longer reported. An install in a heredoc that the `--offline` or `--no-index` of another line hid is now reported, and so is one behind an `&`, as in `pnpm install --offline & pip install flask`.

In a `RUN` with more than one heredoc, such as `bash <<A && bash <<B`, every rule about the commands of a `RUN` reads each script that a shell runs. Most read only the last one. The scripts count as one shell, so a `set -o pipefail` in the first also counts for a pipe in the second, and `use-pipefail` no longer reports that pipe.

`RUN env -a NAME npm i` is read as the `npm i` that it runs. A scan that passed can now fail.

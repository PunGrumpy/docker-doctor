---
"@docker-doctor/cli": patch
---

`use-pipefail` reads a `RUN` the way a shell does. `RUN ["grep", "-E", "a|b", "file"]`, `case "$(uname -m)" in x86_64 | amd64)`, `ID="$(grep -E "a|b" file)"`, `[[ $x =~ (a|b) ]]` and `echo ok >| file` hold no pipe and no longer have a finding. A pipe inside `"$(curl … | head -n1)"` or `bash -c "curl … | sh"` has one now, and so has a pipe in front of the `set -o pipefail` that comes too late for it. `avoid-run-cd` and `useradd-no-log-init` read the script of a `bash -c "…"` as well. A very long word takes time in line with its length.

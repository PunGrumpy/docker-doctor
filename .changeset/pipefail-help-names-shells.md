---
"@docker-doctor/cli": patch
---

The help of `use-pipefail` now tells you first to choose a shell that supports `pipefail`, with the exec form or `SHELL`. It used to start with `set -o pipefail &&`, which fails on Debian-based images whose `/bin/sh` does not support the option.

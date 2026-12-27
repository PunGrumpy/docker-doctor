---
"@docker-doctor/cli": patch
---

A Dockerfile written in a Compose file under `build.dockerfile_inline` is now checked by every Dockerfile rule. Before, a root user, an unpinned base image or a secret in it had no finding. Compose variables are filled in first, and the `args`, the `target` and the `user` of the service count. In a literal block (`|`) a finding points at its instruction, and ignore comments work there as in a Dockerfile. A text that BuildKit refuses is reported as a file that cannot be read.

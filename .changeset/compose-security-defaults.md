---
"@docker-doctor/cli": minor
---

The Compose security rules now read `${VAR:-default}` as its default, like the image, port and mount rules already do. `privileged: ${P:-true}`, `pid: ${PID:-host}`, `cap_add: ["${C:-SYS_ADMIN}"]`, `security_opt: ["${S:-seccomp:unconfined}"]` and a defaulted `network_mode: host` on an exposed model server are now reported, so scans of such files gain findings. A bind mount with `read_only: ${RO:-true}` is no longer reported by prefer-read-only-bind-mount. A value with no default is still unknown and is not reported.

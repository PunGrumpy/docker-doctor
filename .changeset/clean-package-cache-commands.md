---
"@docker-doctor/cli": patch
---

Read the commands of a `RUN` in `clean-package-cache`, in their order. It now finds upgrades, `apk update`, group installs, options with a value, the exec form, `sh -c`, and an install behind the cleanup. It accepts `apt-get distclean`, `find … -delete`, `rm -f /var/cache/apk/*` and tmpfs mounts, and it no longer takes `rm -rf /var/lib/apt/lists/partial` for a cleanup.

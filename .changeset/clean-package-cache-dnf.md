---
"@docker-doctor/cli": minor
---

`clean-package-cache` now reports a `dnf install`, `yum install` or `microdnf install` that leaves its cache in the image layer. Run `dnf clean all` after the install in the same `RUN`, remove `/var/cache/dnf`, or put that directory in a cache mount. `yum clean all` and `microdnf clean all` count too.

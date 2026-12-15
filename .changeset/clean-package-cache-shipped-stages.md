---
"@docker-doctor/cli": patch
---

`clean-package-cache` no longer reports a package install in a build stage that the final image does not build on, because the layers of that stage are thrown away. The final stage and the stages it builds `FROM` are still checked.

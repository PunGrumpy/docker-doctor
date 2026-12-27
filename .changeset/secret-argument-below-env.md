---
"@docker-doctor/cli": patch
---

An `ARG` below an `ENV` of the same name sets the value that later lines see, as in a build. A secret in that `ARG` was missed where an `ENV` used it, and one in the `ENV` was reported where the `ARG` had replaced it.

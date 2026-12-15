---
"@docker-doctor/cli": minor
---

`pin-service-image` now reports the `image` of a `pre_start` step that has no tag or uses `latest`. A step with no `image` runs the image of its service and is not reported.

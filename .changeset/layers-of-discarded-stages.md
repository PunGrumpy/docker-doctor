---
"@docker-doctor/cli": patch
---

`minimize-layers` no longer reports consecutive `RUN` instructions in a stage that the final image does not build on. Those layers are thrown away.

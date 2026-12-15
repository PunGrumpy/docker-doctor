---
"@docker-doctor/cli": patch
---

`order-layers` now also reports `pip3 install`, `npm i`, a bare `yarn`, `go mod download` and `bundle install` when they run after the application source was copied. `pip3` follows the same exceptions as `pip` for local projects, and an earlier `pip3 install` of your dependencies now excuses a later `pip install .`.

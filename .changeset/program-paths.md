---
"@docker-doctor/cli": patch
---

`order-layers` and `use-multi-stage` read a program written with its path, such as `/usr/local/bin/pip3 install` and `/usr/bin/make`. They no longer read a `#` note behind a command, so `pip install --no-deps . # the app` is not reported.

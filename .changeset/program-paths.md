---
"@docker-doctor/cli": patch
---

`order-layers` and `use-multi-stage` read a program written with its path in a system folder, such as `/usr/local/bin/pip3 install` and `/usr/bin/make`, so a scan that passed `--fail-on warning` can now fail. They no longer read a shell comment behind a command, so `pip install --no-deps . # the app` is not reported.

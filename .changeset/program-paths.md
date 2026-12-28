---
"@docker-doctor/cli": patch
---

`order-layers` and `use-multi-stage` read a program written with its path in a system folder, such as `/usr/local/bin/pip3 install` and `/usr/bin/make`, so a scan that passed `--fail-on warning` can now fail. Where a POSIX shell runs the `RUN`, they no longer read a comment behind a command, so `pip install --no-deps . # the app` is not reported, and neither is `pip install . # the app` after a `pip install -r requirements.txt` above the copy.

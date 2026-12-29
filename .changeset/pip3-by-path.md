---
"@docker-doctor/cli": patch
---

`order-layers` no longer reports `/usr/bin/pip3 install .` when the same `pip3` has installed packages in a layer above the copy, or when any `pip3` has installed a requirements file there. `pip3` without its path was read right.

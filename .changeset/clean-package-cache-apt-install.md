---
"@docker-doctor/cli": patch
---

clean-package-cache now reports `apt install` that leaves `/var/lib/apt/lists` in the layer, as it already did for `apt-get install`. The message quotes the spelling you wrote.

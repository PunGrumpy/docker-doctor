---
"@docker-doctor/cli": patch
---

`RUN env -S 'npm ci'` is read as the `npm ci` that it runs, so every rule about the commands of a `RUN` sees it. A scan that passed can now fail.

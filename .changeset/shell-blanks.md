---
"@docker-doctor/cli": patch
---

Every rule that reads the commands of a `RUN` splits its words only at a space, a tab and a line break, as a shell does. In `echo x #1 && apt-get install curl` with a no-break space in front of the `#`, the install runs, so it is now read, and a scan that passed can now fail.

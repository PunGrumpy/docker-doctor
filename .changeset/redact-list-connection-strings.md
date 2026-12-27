---
"@docker-doctor/cli": patch
---

`--verbose` hides the password of a connection string in a list, as in `- DSN=Pwd=hunter2;Server=db`. The finding was there, and the code frame printed the value.

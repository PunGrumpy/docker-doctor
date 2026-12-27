---
"@docker-doctor/cli": patch
---

The `--verbose` code frame hides the whole value of an `ENV` or `ARG` secret that holds a carriage return in the middle of its line. In `ENV API_TOKEN <first part><CR><second part>` it printed the second part, because it took the carriage return for the end of the line. BuildKit keeps it in the value.

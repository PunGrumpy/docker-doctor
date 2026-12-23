---
"@docker-doctor/cli": patch
---

Passwords in a command written as an array are now masked like the same command on a shell line. The code frame of `--verbose` printed the password of `CMD ["redis-server", "--requirepass", "<value>"]`, of the same `command:` in a Compose file, and of `["login", "--password", "<value>"]`, `["curl", "-u", "me:<value>"]`, `["curl", "--user=John Doe:<value>"]` and `["env", "API_KEY=<two words>"]`.

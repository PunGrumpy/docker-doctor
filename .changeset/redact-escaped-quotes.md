---
"@docker-doctor/cli": patch
---

The code frame of `--verbose` now masks the whole of a password that stands in escaped quotes or holds one, as in `CMD ["sh", "-c", "login --password \"two words\""]`, `curl -u "me:a\" b"` or `echo "root:a\"b" | chpasswd`. The mask ended at the first blank or quote and left the rest of the password in the frame.

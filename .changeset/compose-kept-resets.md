---
"@docker-doctor/cli": patch
---

Read a `!reset` that Compose does not apply as an ordinary value. Compose does not look inside an `!override` value, so `web: !override { image: nginx:1.27.0, privileged: !reset true }` runs a privileged container. docker-doctor read no value there and gave the container a full score. The same happened with `!override` on a list or on the whole document, and with `!reset` on a key, as in `!reset API_TOKEN: hunter2`. A finding on such a value has its line now.

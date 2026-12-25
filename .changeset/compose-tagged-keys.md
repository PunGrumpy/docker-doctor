---
"@docker-doctor/cli": patch
---

A `!reset` or `!override` in a Compose file deletes the setting that Compose deletes. Compose compares keys by their text, which is the base64 for a `!!binary` key and the name of the anchor for an alias. `!!binary cHJpdmlsZWdlZA==: !reset false` in a second YAML document leaves the `privileged: true` of the first one in place, and docker-doctor scored the container as if it had no privileges. The other way round, it kept a list that an alias key with `!override` replaces. A finding also has the line of the value that Compose keeps when a merged mapping holds a `!reset`, or when a later document names the setting without a value.

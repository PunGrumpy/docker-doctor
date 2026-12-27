---
"@docker-doctor/cli": patch
---

Refuse a Compose file that some versions of Compose read in another way than docker-doctor does. `web: { image: nginx:1.27.0, ?privileged: true }` runs a privileged container under Docker Compose 2.40, and docker-doctor read a key named `?privileged` and scored the file 100. The same could be done with a tag that holds a comma or a bracket (`cap_add: [!,x ALL]`), an anchor name that holds a colon (`API_TOKEN: &a:value`), and a quoted value that ends its line in an escaped quote and goes on at the start of the next one. docker-doctor now stops at such a place and names its line. It also stops at a mapping behind `<<` that sets one key twice, once through an alias, as in `*flag : true` above `privileged: false`. Compose 2.40 takes the first value there, and later versions take the last one. A list item in brackets that ends in a colon hid a secret too, as in `environment: [API_TOKEN=value:]`. It is read as text now, as Compose reads it.

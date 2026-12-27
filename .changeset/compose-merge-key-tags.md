---
"@docker-doctor/cli": patch
---

Follow Compose for a `!reset` or `!override` that meets a merge key. Compose finds no setting for a tag below a `<<` at the top of a file, so an override file with `<<: { services: { web: { privileged: !reset false } } }` leaves the `privileged: true` of the base file in place. docker-doctor removed the setting and had no finding. A tag on the `<<` of a service replaces the whole service in Compose. docker-doctor kept what the base file sets and reported settings that no container has.

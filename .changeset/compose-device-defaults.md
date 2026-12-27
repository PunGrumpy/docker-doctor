---
"@docker-doctor/cli": patch
---

`no-weakened-confinement` reports each device of a service that a second file or `extends` adds to, when the devices have a default such as `${DISK:-/dev/sda}:/dev/one`. Two of them could count as one, so a scan that passed can now fail.

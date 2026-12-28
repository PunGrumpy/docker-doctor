---
"@docker-doctor/cli": patch
---

A volume in a Compose override, or in a service that `extends` another, takes the place of a volume at the same path in the container also when a default such as `${DATA:-/srv:/data}` holds that path, or when one of the two ends in `/`, in the short and the long form. That is how Compose merges them. Before, an override such as `${DATA:-/tmp:/data}:/var/run/docker.sock` could hide a Docker socket that the base file mounts, so a scan that passed can now fail.

---
"@docker-doctor/cli": patch
---

`require-healthcheck` no longer reports a `dockerfile_inline` whose Compose service has a `healthcheck` that runs a command. One that is turned off, is empty or holds no `test` does not count, also when that comes from `extends`, an override or a default such as `["${CHECK:-NONE}"]`. A Dockerfile that a service builds is still reported, because its image can also run without that service. The hint of `use-depends-on-condition` now reads the healthcheck of a dependency the same way.

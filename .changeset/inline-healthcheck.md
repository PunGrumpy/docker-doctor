---
"@docker-doctor/cli": patch
---

`require-healthcheck` no longer reports a `dockerfile_inline` whose Compose service has a `healthcheck` that runs a command. One that is turned off, is empty or holds no `test` does not count, also when that comes from an override, a default such as `["${CHECK:-NONE}"]` or an `extends` in the same file. A parent in another file is not read, and neither is a `!reset` in a service that extends another, so a healthcheck that is turned off there still counts. A Dockerfile that a service builds is still reported, because its image can also run without that service. The hint of `use-depends-on-condition` now asks the same reader about a dependency. It names a dependency only when that one has no healthcheck or turns it off, so a `test` with an empty command still counts there.

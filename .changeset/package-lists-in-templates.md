---
"@docker-doctor/cli": patch
---

`sort-multiline-args` reads a package list only up to a template tag. In a `Dockerfile.j2` with `yum install deltarpm \` above a line such as `{% endif %}`, it took the words of the tag for packages and reported the list as unsorted.

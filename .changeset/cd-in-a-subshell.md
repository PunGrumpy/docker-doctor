---
"@docker-doctor/cli": patch
---

`avoid-run-cd` no longer reports a `cd` that ends inside its `RUN`: one in a subshell, as in `RUN (cd /opt/tool && ./install.sh)`, and one that goes back, as in `cd src && make install && cd ..`.

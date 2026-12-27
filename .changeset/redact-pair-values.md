---
"@docker-doctor/cli": patch
---

The code frame of `--verbose` now masks the whole value of a secret in a `LABEL`, as it does for `ENV` and `ARG`. `LABEL api_key=<first>&<rest>` printed `<rest>`, and a `;`, an escaped blank or a second quoted part cut the mask short in the same way. A secret in a list of options is masked in every instruction too, such as `-o username=me,password=<value>` for a network mount, `JAVA_OPTS=-Dpassword=<value>` and `CONNECTION="Server=db;Password=<value>"`.

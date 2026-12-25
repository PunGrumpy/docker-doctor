---
"@docker-doctor/cli": patch
---

Read the commands of a `RUN` in `combine-apt-update-install`. An option with a value, such as `apt-get -o Acquire::Retries=3 install`, no longer hides the install, an update in front of `apt-get build-dep` is no longer reported, and neither is a command that is only printed. The exec form is read too, and an update that stands behind the install is reported.

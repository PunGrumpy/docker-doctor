---
"@docker-doctor/cli": patch
---

A Dockerfile instruction that holds a lone carriage return, U+2028 or U+2029 is no longer skipped. BuildKit reads these as spaces, so `ENV DB_PASSWORD=<value>` followed by one of them and a second variable builds and puts the password in the image, and the scan reported nothing. An instruction indented with U+0085, which BuildKit also reads as a space, is no longer skipped either.

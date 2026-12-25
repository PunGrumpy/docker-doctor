---
"@docker-doctor/cli": patch
---

The code frame of `--verbose` now masks a password to the end of its shell word when only a part of it stands in quotes. A shell reads `me:"two words"` and `"two "'words'` as one word, but the mask ended at the first blank or at the next quote and left the rest in the frame. This covers `API_KEY=a"b c"`, `curl -u me:"a b"`, `docker login -p "a b"'c d'`, `echo root:"a b" | chpasswd`, a URL query in quotes or between two empty strings (`''https://<url>''words`), `export "API_KEY=two words"`, and the same commands inside `sh -c '...'`. It also covers each account of a list for `chpasswd`, as in `printf 'me:<value>\nroot:'"$ROOT_PW" | chpasswd`, which was printed in full. The value of a flag or an assignment whose quote never closes, as in `RUN login --password 'two words`, is masked to the end of its instruction, in a finding that quotes the command too.

---
"@docker-doctor/cli": patch
---

`docker-doctor install` that is stopped by Ctrl-C now says which agents got the skill and which did not. Before, it ended without a word, and some agents had the new skill and some the old one.

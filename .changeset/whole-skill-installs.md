---
"@docker-doctor/cli": patch
---

`docker-doctor install` that is stopped half way, or run twice at once, now leaves a whole skill instead of part of one. The same holds for the GitHub workflow and the `.docker-doctor/` folder. A skills folder that links out of the project is refused, and an install that fails says so on stderr.

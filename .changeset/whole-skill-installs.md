---
"@docker-doctor/cli": patch
---

`docker-doctor install` that is stopped half way, or run several times at once, no longer leaves a half-written skill, and the GitHub workflow and the `.docker-doctor/` folder are written with the same care. A folder that cannot be moved, such as one from an image layer in a container, is still updated file by file, and there a failure can leave old and new files mixed, as before. In a git repository, a skills folder that links to a place outside it is refused. An install that fails says so on stderr, and a handoff says when it could not install the skill.

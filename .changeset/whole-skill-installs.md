---
"@docker-doctor/cli": patch
---

`docker-doctor install` that is stopped half way, or run several times at once, no longer leaves half a skill. The GitHub workflow and the `.docker-doctor/` folder are written the same way. Where a folder cannot be renamed, such as a skill from an image layer in a container or one in a read-only folder, the files are still written as before, without that promise. In a git repository, a skills folder that links to a place outside it is refused. An install that fails says so on stderr, and a handoff says when it could not install the skill.

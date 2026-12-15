---
"@docker-doctor/cli": patch
---

The interactive scan no longer writes through a symlink that leaves the project. If `.github/workflows/docker-doctor.yml` or a directory above it links outside the repository or to a missing file, the CLI reports an error and writes nothing, and it leaves a `.gitignore` that links outside the scanned directory unchanged.

---
"@docker-doctor/cli": patch
---

The `use-dockerignore` fix now says where BuildKit reads the file: at the root of the build context, or as `<Dockerfile name>.dockerignore` beside the Dockerfile. It no longer tells you to put `.dockerignore` beside a Dockerfile in a subdirectory, which a build such as `docker build -f docker/Dockerfile .` never reads.

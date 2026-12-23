---
"@docker-doctor/cli": patch
---

`no-unsafe-build-features` reports an untrusted frontend that a Dockerfile names with `// syntax=`. BuildKit reads that form when no `# syntax=` line names a frontend, and hands the build to the image. The scan read only the form with `#`, so such a file could score 100.

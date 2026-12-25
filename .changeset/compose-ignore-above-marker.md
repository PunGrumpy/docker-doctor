---
"@docker-doctor/cli": patch
---

A `# docker-doctor-ignore` comment above the `---` or `%YAML` line at the top of a Compose file now covers the first line below it. It pointed at the marker itself before and did nothing.

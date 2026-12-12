---
"@docker-doctor/cli": patch
---

`prefer-copy-over-add` no longer flags ADD instructions that clone Git sources or extract local zstd-compressed tar archives. Plain files, zip archives, bare zstd files and local `.git` paths still prefer COPY.

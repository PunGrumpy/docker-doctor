---
"@docker-doctor/cli": patch
---

`prefer-copy-over-add` no longer flags ADD instructions that clone Git sources, extract local zstd-compressed tar archives, or mix those sources with plain files. Plain files, zip archives, bare zstd files, local `.git` paths, multiple plain sources and archives copied with `--unpack=false` still prefer COPY.

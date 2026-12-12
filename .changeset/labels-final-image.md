---
"@docker-doctor/cli": patch
---

`require-labels` now reports missing labels at the final `FROM`. It follows named parent stages and ignores labels from stages used only by `COPY --from`.

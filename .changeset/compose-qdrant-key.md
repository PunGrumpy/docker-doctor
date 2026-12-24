---
"@docker-doctor/cli": patch
---

`no-exposed-unauthenticated-service` now reads the key of Qdrant as Qdrant does. A read-only key counts, and so does a config or a secret under `/qdrant/config`. A key that defaults to nothing, as in `${QDRANT_KEY:-}`, no longer does.

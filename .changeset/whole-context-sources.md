---
"@docker-doctor/cli": patch
---

`order-layers` and `use-dockerignore` know every way to copy the whole build context: `COPY / /app/`, `COPY ../ /app/`, `COPY ././ /app/` and `COPY ${SRC:-.} /app/` count as `COPY . /app/` does.

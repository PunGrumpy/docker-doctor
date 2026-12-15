---
"@docker-doctor/cli": patch
---

Base image rules now follow an `ARG` default that uses an earlier `ARG`, so `ARG TAG=latest`, `ARG BASE=node:${TAG}` and `FROM ${BASE}` are reported as `node:latest`. `no-root-user` now applies `ARG` defaults too, so it judges the image or stage that `FROM ${BASE}` uses. It also no longer reports .NET chiseled images or `nginxinc/nginx-unprivileged`, which run as a non-root user.

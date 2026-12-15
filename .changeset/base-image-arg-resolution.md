---
"@docker-doctor/cli": patch
---

Base image rules now follow an `ARG` default that uses an earlier `ARG`, so `ARG TAG=latest`, `ARG BASE=node:${TAG}` and `FROM ${BASE}` are reported as `node:latest`.

---
name: docker-author
description: Use when writing, scaffolding, or refactoring a Dockerfile or Docker Compose file — "write me a Dockerfile", "containerize/dockerize this app", "add Docker", or editing an existing Dockerfile/compose.yaml. Applies production defaults (multi-stage, non-root, pinned slim base, layer caching, .dockerignore, healthcheck) and self-verifies with docker-doctor. Companion to the `docker-doctor` scan skill.
version: "1.0.0"
---

# Docker Author

Write Dockerfiles and Compose files that pass a `docker-doctor` scan on the first try. Every default below maps to a rule the scanner enforces — this skill front-loads them so the generated file starts at a high health score instead of being fixed afterward.

**The loop:** author → `npx @docker-doctor/cli@latest . --verbose` → fix anything flagged → aim for `Excellent 🏆` (score ≥ 90). Don't hand back a Dockerfile you haven't scanned.

## Production defaults (each maps to a docker-doctor rule)

Apply these when authoring. If you deviate, say why.

| Default | Rule it satisfies |
| --- | --- |
| **Multi-stage build** — a `build`/`deps` stage separate from the slim runtime stage | `use-multi-stage`, `avoid-dev-dependencies` |
| **Pin the base image** to a concrete tag (never `latest`, never bare) — prefer digest for reproducibility | `pin-image-version` |
| **Slim/alpine/distroless runtime base** (e.g. `node:22-alpine`, `python:3.12-slim`), or a Docker Hardened Image (see below) | `prefer-slim-base` |
| **Run as non-root** — create a user and `USER node` / `USER 1000` before `CMD` | `no-root-user`, `useradd-no-log-init` |
| **No secrets in `ENV`/`ARG`** — pass at runtime or use `RUN --mount=type=secret` | `no-secrets-in-env` |
| **Official BuildKit frontend and sandboxed `RUN`s** (`# syntax=docker/dockerfile:1`, no `--security=insecure` or `--network=host`) | `no-unsafe-build-features` |
| **`COPY` not `ADD`** (except local tar auto-extract); `ADD` a remote URL only with `--checksum` | `prefer-copy-over-add`, `no-add-remote` |
| **Cache-friendly layer order** — copy manifests + install deps _before_ copying source | `order-layers` |
| **One `RUN` per logical step**, `&&`-chained; `apt-get update && apt-get install` in the same layer | `minimize-layers`, `combine-apt-update-install`, `avoid-run-cd` |
| **Clean package caches in the same layer** (`rm -rf /var/lib/apt/lists/*`, `--no-cache`, `npm ci --omit=dev`) | `clean-package-cache` |
| **`SHELL ["/bin/bash", "-o", "pipefail", "-c"]`** before piped `RUN`s on Debian or Ubuntu bases, whose `/bin/sh` is dash | `use-pipefail` |
| **`SHELL ["/bin/sh", "-o", "pipefail", "-c"]`** before piped `RUN`s on Alpine, which has no bash; its BusyBox `sh` supports `pipefail` | `use-pipefail` |
| **Absolute `WORKDIR`** (e.g. `/app`), set once | `absolute-workdir` |
| **Exec-form `CMD`/`ENTRYPOINT`** — JSON array, so signals propagate | `use-exec-form` |
| **`HEALTHCHECK`** for long-running services | `require-healthcheck` |
| **OCI `LABEL`s** (`org.opencontainers.image.source`, `.title`, …) | `require-labels` |
| **Sorted multi-line args** (alphabetize package lists) | `sort-multiline-args` |
| **Ship a `.dockerignore`** (`.git`, `node_modules`, build output, secrets) | `use-dockerignore` |

Beyond the rules: enable **BuildKit** and use `RUN --mount=type=cache` for package managers (faster rebuilds without bloating layers) and `RUN --mount=type=secret` for build-time credentials (keeps them out of the image).

## Canonical multi-stage template (Node — adapt per stack)

```dockerfile
# syntax=docker/dockerfile:1
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

FROM node:22-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:22-alpine AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
LABEL org.opencontainers.image.source="https://github.com/acme/app"
COPY --from=build /app/dist ./dist
COPY --from=prod-deps /app/node_modules ./node_modules
USER node
HEALTHCHECK --interval=30s --timeout=3s CMD wget -q --spider http://localhost:3000/health || exit 1
CMD ["node", "dist/server.js"]
```

### Docker Hardened Images

[Docker Hardened Images](https://docs.docker.com/dhi/) (`dhi.io/<image>:<tag>`) are an option for both kinds of stage. Docker documents two variants. A `-dev` tag, such as `dhi.io/node:24-dev`, has a shell, a package manager and a root user, so use it for build stages. The runtime variant has none of those, so use it for the final stage. It runs as non-root by default, so it needs no `USER`. With no shell, the final stage cannot run a shell-form `CMD` or the `wget` health check above, so keep `CMD` in exec form and point `HEALTHCHECK` at a binary the image has. Pulling from `dhi.io` needs `docker login dhi.io`. docker-doctor treats every `dhi.io` image as minimal, and a runtime variant as non-root.

## Compose defaults (each maps to a Compose rule)

| Default | Rule |
| --- | --- |
| **No top-level `version:` key** (obsolete in Compose v2) | `no-version-key` |
| **Pin service images** to a concrete tag or digest (`nginx:1.27-alpine`, never `nginx` or `nginx:latest`) | `pin-service-image` |
| **No literal secrets in `environment` or `build.args`** (use `secrets:`, or a `${VAR}` with no literal default in `environment`) | `no-plaintext-secrets` |
| **Resource limits** — `deploy.resources.limits` (cpus/memory) per service | `require-resource-limits` |
| **`restart:` policy** (`unless-stopped` / `on-failure`) | `require-restart-policy` |
| **`depends_on` with `condition: service_healthy`**, not the short list form | `use-depends-on-condition` |
| **Narrow bind mounts** — mount `./data`, never `/`, `~`, `~/.ssh`, `../` or `/etc` | `no-broad-bind-mount` |
| **Read-only host mounts** — `:ro` / `read_only: true` on any bind mount outside the project unless the service writes to it | `prefer-read-only-bind-mount` |
| **No Docker socket bind mount** — a filtering socket proxy instead, or for an MCP gateway, static mode (`--static=true`, each MCP server its own service; experimental) | `no-docker-socket-mount` |
| **No host namespaces** — no `pid`, `ipc`, `uts`, `cgroup` or `userns_mode` set to `host`, and `shm_size` for shared memory | `no-host-namespaces` |
| **Keep confinement** — no `SYS_ADMIN`, `SYS_MODULE`, `SYS_RAWIO` or `DAC_READ_SEARCH` in `cap_add`, no `unconfined` or `label:disable` in `security_opt`, and never `cap_add: [ALL]` | `no-weakened-confinement`, `no-privileged-service` |
| **Models in the top-level `models:` element** — declare each with a pinned tag (`model: ai/gemma3:4B-Q4_0`, not `ai/gemma3`), and list only declared names under a service's `models:` | `pin-model-version`, `undefined-model-reference` |
| **Loopback for unauthenticated AI services** — bind Ollama, Qdrant and Docker Model Runner to `127.0.0.1` or an internal network, and never publish an MCP gateway started with `--allow-unauthenticated` or Open WebUI with `WEBUI_AUTH=false`. An internal network does not make Model Runner safe. Its API has no authentication, so every container on that network can pull, load and run models. Attach only the services that call it | `no-exposed-unauthenticated-service` |
| **Keep the MCP gateway's protections** — never set `--verify-signatures=false` or `--block-secrets=false` in its `command`, or `DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS` in its `environment` | `no-weakened-mcp-gateway` |

## Verify before handing off

```bash
npx @docker-doctor/cli@latest . --verbose
```

Fix every `ERROR`, then `WARN`. If a flagged rule genuinely doesn't apply, don't silently ignore it — either explain the trade-off or configure it (see the `docker-doctor` skill's `references/explain.md`). Inside this repo, run `bun packages/docker-doctor/src/cli.ts .` instead of `npx`.

If a Docker daemon is available, also run `docker build --check .`. It runs Docker's own [build checks](https://docs.docker.com/build/checks/), such as stage name casing and undefined variables, without building the image.

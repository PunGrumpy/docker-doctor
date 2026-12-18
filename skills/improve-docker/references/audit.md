# Docker audit dimensions

Assess every discovered Dockerfile and Compose file across these five categories. The main skill groups scan diagnostics by category; this reference adds judgment the scanner can't make. Confirm every finding at `file:line` before it becomes a plan.

## 1. Security

- Base image provenance — official/verified publisher? Known-vulnerable tag?
- Attack surface — is a full OS shipped where distroless/scratch would do?
- Build-time secrets leaking into layers (check for tokens in `ARG`, `COPY` of `.env`/`.npmrc`).

## 2. Image Size

- Is a multi-stage build used to keep build toolchains out of the runtime image?
- Build-context bloat — is `.dockerignore` actually excluding `node_modules`, `.git`, build output?
- Large `COPY . .` early in the file that busts cache and pulls in junk.

## 3. Performance (build & cache)

- Layer ordering — are dependency-install layers above source-copy layers so edits don't reinstall deps?
- BuildKit cache mounts (`RUN --mount=type=cache`) for package managers?
- Redundant/duplicated `RUN` steps that could chain.

## 4. Best Practices

- Signal handling — exec-form entrypoints + an init (`tini`) for PID 1 zombie reaping?
- Reproducibility — pinned dependency versions inside `RUN`, not just the base image.
- Documentation — OCI labels present and pointing at the real source repo.

## 5. Compose

- Networks & isolation — services on scoped networks, not all on the project's `<project>_default` network that Compose creates and joins every service to.
- Named volumes vs bind mounts for stateful data.
- Healthcheck definitions that `depends_on: condition: service_healthy` can actually key off.

---

**Leverage reminder:** severity from the scanner is _not_ priority. Rank each confirmed finding by impact ÷ effort. A public-facing image running as root (`no-root-user`, one-line fix) outranks shaving megabytes off an internal image.

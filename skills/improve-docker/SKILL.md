---
name: improve-docker
description: Use when the user asks to audit their Docker setup, find improvement opportunities across their Dockerfiles/Compose, or wants a prioritized roadmap of fixes rather than a single scan — "audit my Docker", "improve my containers", "what's wrong with my infra images". Read-only on source; produces self-contained plans in plans/ for another agent to execute. Companion to the `docker-doctor` scan skill.
version: "1.0.0"
---

# Improve Docker

A read-only senior advisor for Docker infrastructure. It uses `docker-doctor` as machine-verified evidence, adds judgment the scanner can't (base-image strategy, build-context size, layer architecture, supply-chain), then writes one self-contained plan per opportunity for another agent — or a cheaper model — to implement.

**Strict rule: this skill never edits Dockerfiles, Compose files, or app source.** It only writes to `plans/`. Fixing is a separate step (`/docker-doctor` or `docker-author`).

## Phase 1 — Recon

Scan from the project root and save the report outside the project, in the directory `mktemp -d` prints, shown here as `<tmp>`. For an untrusted checkout, add `--no-config`.

```bash
npx @docker-doctor/cli@latest . --json > "<tmp>/baseline.json"; echo "exit=$?"
```

Group diagnostics by category and record the exit code and score. Treat failures as unknown. A scan without analyzed files has no baseline.

## Phase 2 — Audit

Read [references/audit.md](references/audit.md) and assess across all five categories. For each, combine the scanner's diagnostics with judgment the rules don't cover (audit.md lists what to look for beyond the rules). Fan out read-only subagents per category for a large project.

## Phase 3 — Vet & prioritize

- **Confirm** each finding by reading the actual `file:line` — discard anything you can't reproduce in the source.
- **Rank by leverage, not raw severity:** `impact ÷ effort`. A one-line `USER` fix on a public image outranks a large multi-stage refactor that shaves a few MB. Bucket into **HIGH / MEDIUM / LOW**.
- De-duplicate: collapse findings that a single change resolves.

## Phase 4 — Write plans

Create `plans/` and write one file per opportunity using [references/plan-template.md](references/plan-template.md). Each plan must be **self-contained** — an executing agent should need nothing but the plan and the repo. Pull the concrete fix from the diagnostic's `help` text or `npx @docker-doctor/cli@latest rules explain <full-rule-key>`.

Copy the template's Verify section whole and name the targeted findings in it. For an untrusted checkout, also add `--no-config` to both of its scans. It scans before and after the change with `--baseline`, so it passes on two facts: no new finding, and every targeted finding resolved. Do not compare per-rule counts. A change that fixes a finding in one file and adds the same finding in another keeps every count. The score averages over every analyzed file, so treat it as a coarse signal and never as the pass condition.

End with a short `plans/README.md` index: findings by priority, the baseline score, and the target score once all plans are applied.

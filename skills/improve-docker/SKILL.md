---
name: improve-docker
description: Use when the user asks to audit their Docker setup, find improvement opportunities across their Dockerfiles/Compose, or wants a prioritized roadmap of fixes rather than a single scan — "audit my Docker", "improve my containers", "what's wrong with my infra images". Read-only on source; produces self-contained plans in plans/ for another agent to execute. Companion to the `docker-doctor` scan skill.
version: "1.0.0"
---

# Improve Docker

A read-only senior advisor for Docker infrastructure. It uses `docker-doctor` as machine-verified evidence, adds judgment the scanner can't (base-image strategy, build-context size, layer architecture, supply-chain), then writes one self-contained plan per opportunity for another agent — or a cheaper model — to implement.

**Strict rule: this skill never edits Dockerfiles, Compose files, or app source.** It only writes to `plans/`. Fixing is a separate step (`/docker-doctor` or `docker-author`).

## Phase 1 — Recon

Scan from the project root and save the report outside the project. Every plan verifies against this file. For an untrusted checkout, add `--no-config` here and in every plan.

```bash
npx @docker-doctor/cli@latest . --json > /tmp/docker-doctor-baseline.json; echo "exit=$?"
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

Every plan's verification step is mechanical. After the change, scan again from the same directory with `--baseline` pointing at the saved report, and write the second report to a different file:

```bash
npx @docker-doctor/cli@latest . --json --fail-on info --baseline /tmp/docker-doctor-baseline.json > /tmp/docker-doctor-after.json; echo "exit=$?"
node -e 'const [before, after] = process.argv.slice(1).map((f) => require(f)); const left = new Set([...after.diagnostics, ...after.suppressed].map((d) => d.fingerprint)); console.log(before.diagnostics.filter((d) => !left.has(d.fingerprint)).map((d) => d.rule + " " + d.file + ":" + d.line));' /tmp/docker-doctor-baseline.json /tmp/docker-doctor-after.json
```

The scan must exit `0` and `baseline.new` must be `0`. The second command lists the findings the change resolved, and every finding the plan targets must be in it. A finding moved to `suppressed` by an ignore comment is not resolved. A finding on an instruction or Compose entry the change edited counts as new even if it was there before, because its fingerprint covers that text. Fix it or say in the plan's result that it was already there. Do not compare per-rule counts. A change that fixes a finding in one file and adds the same finding in another keeps every count, but `--baseline` reports it as new. Exit `2` means a file could not be analyzed, so the reports cannot be compared. Fix that file and scan again first. The score averages over every analyzed file, so treat it as a coarse signal and never as the pass condition.

End with a short `plans/README.md` index: findings by priority, the baseline score, and the target score once all plans are applied.

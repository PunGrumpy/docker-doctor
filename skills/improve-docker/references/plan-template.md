# Plan template

One file per opportunity under `plans/`, named `<priority>-<short-slug>.md` (e.g. `high-run-as-non-root.md`). Fill every section. The plan must be self-contained — an executing agent should need only this file and the repo.

```markdown
# <Title — the outcome, not the rule name>

- **Priority:** HIGH | MEDIUM | LOW (impact ÷ effort — not the scanner severity)
- **Category:** Security | Image Size | Performance | Best Practices | Compose
- **File(s):** path/to/Dockerfile:12, docker-compose.yaml:8
- **Rule(s):** docker-doctor/no-root-user (omit if judgment-only, no rule)

## Problem

What's wrong and why it matters in production — concrete consequence (breakout risk, cache miss, image bloat, no auto-heal). Quote the offending lines.

## Fix

The exact change. Show before → after diff-style snippets. Pull the recipe from the diagnostic `help` or `npx @docker-doctor/cli@latest rules explain <full-rule-key>`. If it interacts with other findings (e.g. multi-stage refactor touches image-size + performance), say so.

## Verify

Run every command from the project root. If `/tmp/docker-doctor-baseline.json` is missing, or another plan has changed the project since it was saved, save it again before you edit: `npx @docker-doctor/cli@latest . --json > /tmp/docker-doctor-baseline.json`.

- [ ] `npx @docker-doctor/cli@latest . --json --fail-on info --baseline /tmp/docker-doctor-baseline.json > /tmp/docker-doctor-after.json; echo "exit=$?"` prints `exit=0` and the report has `baseline.new` `0` (exit `2` means a file was not analyzed, so the reports cannot be compared)
- [ ] `node -e 'const [before, after] = process.argv.slice(1).map((f) => require(f)); const left = new Set([...after.diagnostics, ...after.suppressed].map((d) => d.fingerprint)); console.log(before.diagnostics.filter((d) => !left.has(d.fingerprint)).map((d) => d.rule + " " + d.file + ":" + d.line));' /tmp/docker-doctor-baseline.json /tmp/docker-doctor-after.json` lists `<rule> <file>:<line>` for every finding this plan targets (the score is a coarse signal, not the check)
- [ ] Image still builds: `docker build .` (and `docker compose config` if Compose changed)

## Risks / notes

Anything that could break at runtime (non-root file permissions, healthcheck endpoint must exist, distroless has no shell). Empty if none.
```

## Rules for good plans

- **Self-contained:** no "see the audit" references — inline what the executor needs.
- **One concern per plan:** if a change spans categories, pick the primary and cross-link the others.
- **Verifiable:** every plan ends in a mechanical check (no new finding and the targeted findings resolved in a `--baseline` re-scan, `docker build`), never "looks good".
- **Honest priority:** a one-line security fix on a public image beats a big refactor that shaves megabytes off an internal one.

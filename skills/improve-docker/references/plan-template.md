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

Run every command from the project root. Run `mktemp -d` once and put the path it prints in place of `<tmp>`. Before you edit, save a report: `npx @docker-doctor/cli@latest . --json > "<tmp>/before.json"; echo "exit=$?"`. `exit=1` only means it has findings. `exit=2` means a file could not be analyzed, so fix that file and save again.

- [ ] `npx @docker-doctor/cli@latest . --json --fail-on info --baseline "<tmp>/before.json" > "<tmp>/after.json"; echo "exit=$?"` prints `exit=0`, so the change added no finding. A finding on an instruction or Compose entry you edited counts as new even if it was there before. Fix it, or say in the result that it was already there
- [ ] `node -e 'const [before, after] = process.argv.slice(1).map((f) => require(f)); const left = new Set([...after.diagnostics, ...after.suppressed].map((d) => d.fingerprint)); console.log(before.diagnostics.filter((d) => !left.has(d.fingerprint)).map((d) => d.rule + " " + d.file + ":" + d.line));' "<tmp>/before.json" "<tmp>/after.json"` lists `<rule> <file>:<line>` for every finding this plan targets. A finding hidden by an ignore comment is not resolved, so it is not listed
- [ ] Image still builds: `docker build .` (and `docker compose config` if Compose changed)

## Risks / notes

Anything that could break at runtime (non-root file permissions, healthcheck endpoint must exist, distroless has no shell). Empty if none.
```

## Rules for good plans

- **Self-contained:** no "see the audit" references — inline what the executor needs.
- **One concern per plan:** if a change spans categories, pick the primary and cross-link the others.
- **Verifiable:** every plan ends in a mechanical check (no new finding and the targeted findings resolved in a `--baseline` re-scan, `docker build`), never "looks good".

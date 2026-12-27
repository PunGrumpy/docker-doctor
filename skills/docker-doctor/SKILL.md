---
name: docker-doctor
description: Use when finishing a Docker change, before committing a Dockerfile or Compose file, or when the user types `/docker-doctor`, asks to scan, triage, or clean up Docker diagnostics. Covers security, performance, best practices, Compose, and image size. Includes a regression check and a full local-triage workflow.
version: "1.0.0"
---

# Docker Doctor

When `docker-doctor` is on PATH, run it so a sandbox's pinned version is the one that scans. Otherwise run `npx @docker-doctor/cli@latest`.

Pass `--no-config` when you scan a repository the user did not author. A JavaScript or TypeScript config there runs as code, and any config or ignore comment there can hide findings.

## After editing a Dockerfile or Compose file:

Save a report before you touch anything, outside the project. After your change, scan again with `--baseline` pointing at it. The second scan fails only on findings the saved report does not have.

Run `mktemp -d` once and put the path it prints in place of `<tmp>` in every command. Another agent on this machine would overwrite a fixed name.

```bash
npx @docker-doctor/cli@latest . --json > "<tmp>/before.json"   # BEFORE editing, findings are expected; stop if analysis fails
npx @docker-doctor/cli@latest . --json --fail-on info --baseline "<tmp>/before.json" > "<tmp>/after.json"; echo "exit=$?"   # AFTER editing
```

If you have already edited, save the first report from the commit before your change instead, here `HEAD`:

```bash
rm -rf "<tmp>/base" && mkdir "<tmp>/base" && git archive -o "<tmp>/base.tar" HEAD && tar -xf "<tmp>/base.tar" -C "<tmp>/base" && (cd "<tmp>/base" && npx @docker-doctor/cli@latest . --json > "<tmp>/before.json"); echo "exit=$?"; rm -rf "<tmp>/base" "<tmp>/base.tar"
```

That copy lacks the user's uncommitted edits, an untracked `.env`, `node_modules`, submodules, and any gitignored or `export-ignore` file, so findings that come from them look new although you did not add them. When the project has a Docker file or `.env` like that, when there is no commit (`exit=128`), or when stderr says `Failed to load config file`, make a full copy instead:

```bash
rm -rf "<tmp>/base" && cp -R . "<tmp>/base"
```

Undo your own edits in `<tmp>/base`, not in the project. Then scan the copy:

```bash
(cd "<tmp>/base" && npx @docker-doctor/cli@latest . --json > "<tmp>/before.json"); echo "exit=$?"; rm -rf "<tmp>/base"
```

Findings match by their path from the scanned directory, so scan the same directory of the project both times, or every finding looks new. Never redirect the second scan into the file you pass to `--baseline`. The shell empties that file before docker-doctor reads it.

The CLI scans the whole project, so the second report lists every finding. Read it in this order:

1. **Exit code.** `0` means your change added no finding of any severity. `1` means it added at least one, or the saved report could not be used, and stderr says which. If stderr says `unknown option '--fail-on'` or `unknown option '--baseline'`, the CLI predates the flag. Then save a plain `--json` report after your change too, and count `diagnostics[]` by `rule` and `file` in both. A pair with more findings after your change is a regression. Skip steps 2 and 3, which need the newer CLI. `2` means a file could not be read or parsed, so the scan is incomplete and nothing else is comparable. Fix the file named on stderr, then scan again.
2. **New findings.** `baseline.new` counts them, and each has `"new": true` in `diagnostics[]`. Fix every one before committing, even when the score did not move. A finding on an instruction or Compose entry you edited counts as new even if it was there before, because its fingerprint covers that text. Fix it or tell the user it was already there. `baseline.resolved` counts the findings your change fixed.
3. **Suppressed findings.** `--baseline` never looks at `suppressed[]`. An ignore comment moves a finding out of `diagnostics`, so list the suppressed findings that are new since the saved report. Any entry is a regression. A Docker Sandbox may have no `node`. The Docker Doctor kit ships one at `/opt/docker-doctor/node`.

```bash
node -e 'const [before, after] = process.argv.slice(1).map((f) => require(f)); const old = new Set(before.suppressed.map((d) => d.fingerprint)); console.log(after.suppressed.filter((d) => !old.has(d.fingerprint)));' "<tmp>/before.json" "<tmp>/after.json"
```

4. **Score.** A coarse signal only. It averages the penalty over every analyzed file, so a new error in one file of a large project can leave the score almost unchanged. Never accept a change because the score held.

When no file was analyzed, the report has no score. `score` and `label` are `null`, `analyzedFiles` is `0`, `--score` prints nothing, and stderr carries a warning. That happens when no Dockerfile or Compose file was found, or when none of the files found could be parsed or had anything to check. Compare exit codes and findings only.

## Ignore comments

A comment such as `# docker-doctor-ignore no-root-user -- the platform sets the user` above an instruction (or trailing a Compose line) moves one finding from `diagnostics` to `suppressed`. It counts toward neither the score nor the exit code. `# docker-doctor-ignore-file <rule>` at the top of a file covers the whole file.

**Never add an ignore comment unless the user asks for it in this conversation.** Fix the finding instead. If you think a finding is wrong, name the rule and say why, and let the user decide. A comment you add on your own hides the finding from the very check you are running. When the user does ask, name the rule, put the comment at the line the finding points to, give a reason after `--`, and tell the user what you suppressed. [Inline ignore comments](https://docker-doctor.vercel.app/docs/reference/configuration#inline-ignore-comments) lists the exact placement rules.

## /docker-doctor — full local triage workflow

When the user types `/docker-doctor`, says "run docker doctor", or asks for a full triage / cleanup pass (not just a regression check), run this scan → triage → fix → validate loop. It edits the working tree directly — **never commit, never open a PR.**

1. **Scan.** `npx @docker-doctor/cli@latest . --verbose` and read every diagnostic. Each one carries its rule key (e.g. `docker-doctor/no-root-user`), severity, file:line, and a `Help:` line with the canonical fix.
2. **Triage.** Order by severity: `ERROR` → `WARN` → `INFO`. Within a severity, prefer security fixes first. Skip nothing silently — if you choose not to fix something, say why.
3. **Fix.** Apply the `Help:` recipe from the scan output to the working tree. `npx @docker-doctor/cli@latest rules explain <rule>` prints the rule's category, default severity and description next to the same fix text (the full key `docker-doctor/no-secrets-in-env` or the short name `no-secrets-in-env`). For the full explanation with examples, read the rule's page at `https://docker-doctor.vercel.app/docs/reference/rules/<short-name>`.
4. **Validate.** Re-run `npx @docker-doctor/cli@latest . --verbose`. Confirm the diagnostics you targeted are gone and no other rule gained findings. Repeat until the exit code is `0` and every remaining finding is one you chose to keep and explained. The score should rise or hold. It is a summary, not proof.

## Configuring or explaining rules

To explain a rule or change which rules run, follow [references/explain.md](references/explain.md).

# Security model

This file describes who and what docker-doctor trusts, so security reviews and scans judge findings against it. To report a vulnerability, use GitHub's private advisory flow: https://github.com/PunGrumpy/docker-doctor/security/advisories/new

## Assets

- Secrets in the CI of Action users, above all `GITHUB_TOKEN`.
- Integrity of the published CLI, the Action and their release workflow.

## Trust boundaries and entry points

- **Scanned repository → scanner**: Dockerfiles, Compose files and config may come from an untrusted pull request. `config/loader.ts` `import()`s a JS/TS config, which is code execution from the scanned repository.
- **Report → terminal and PR comment**: scanned file text is printed and posted, so escape sequences and markdown in it reach readers.
- **Action → GitHub**: the sticky PR comment and commit status use `GITHUB_TOKEN`; the `version` input installs the CLI from npm.
- **Agent handoff**: writes into the scanned checkout, and is not offered after a `--no-config` scan.

## Attackers that matter

- A contributor opening a malicious pull request against a repository that runs the Action or CLI.
- A supply-chain attacker targeting the release workflow or npm publish.

## Existing controls

- Inputs reach the Action through its own steps, not inlined into shell.
- The CLI reads a Dockerfile or Compose file only when it resolves to a regular file inside the scanned directory. A symlink that points outside it, or at a device or a FIFO, fails the scan unread. Symlinked directories are never followed.

## Out of scope

- `apps/web` (docs site) and `packages/videos`.

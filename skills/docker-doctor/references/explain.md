# Explaining and configuring rules

The examples use `npx @docker-doctor/cli@latest`. If `docker-doctor` is on PATH, use it instead.

## Workflow

1. Identify the rule key from the diagnostic — always the full key, e.g. `docker-doctor/no-root-user`.
2. Explain it before changing anything:

```bash
npx @docker-doctor/cli@latest rules explain docker-doctor/no-root-user
```

3. Stop after explaining unless the user asked for a configuration change.
4. Choose the narrowest change from the decision guide. Edit the project's existing config file or `dockerDoctor` key in `package.json`. If neither exists, create `docker-doctor.config.json` with a `$schema` key, because a JSON config loads whatever module type `package.json` sets, while a `.ts` config with `export default` fails to load under `"type": "commonjs"`:

```json
{
  "$schema": "https://docker-doctor.vercel.app/schema.json",
  "rules": {
    "docker-doctor/no-root-user": "off"
  }
}
```

5. Validate the change did what they wanted:

```bash
npx @docker-doctor/cli@latest . --verbose
```

> The config file needs the **full** key (`docker-doctor/no-root-user`). A bare id (`no-root-user`) matches nothing there and prints an `Unknown rule` warning. `rules explain` accepts either form. `rules list` and `rules explain` are the only `rules` subcommands — everything else is done in the config file.

Run `npx @docker-doctor/cli@latest rules list` to find full rule keys and categories.

## Decision guide

Match the change to the intent — prefer the narrowest one:

- **User asks to disable one rule** → set it off in `rules`: `"docker-doctor/<key>": "off"`. The rule stops running everywhere.
- **Rule is fine but wrong severity** → set `"docker-doctor/<key>": "warning"` (or `"error"` / `"info"`) in `rules`. This works today via the per-rule override.
- **A whole area is unwanted** (e.g. all image-size rules) → set the category off: `categories: { "Image Size": "off" }`.
- **A whole area needs a different severity** → set the category to that severity: `categories: { Security: "error" }` makes every Security rule an error unless a `rules` entry overrides it.
- **A specific file should be exempt from everything** → add a glob to `ignore.files` (e.g. `ignore: { files: ["vendored/**"] }`). docker-doctor drops matching files from discovery before any rule runs, so they don't appear in the report. `**` crosses directories; `*` and `?` stay within one path segment.

How this actually combines: severity resolves in one cascade — a `rules` entry for the rule key, then a `categories` entry for the rule's category, then the rule's default. The first one present wins. `"off"` at either level drops the rule from the scan.

## Educating the user

When explaining a rule, lead with the `Description` and `Help / Fix` guidance from `rules explain`. Only after the user understands what the rule catches should you offer to disable it — many "annoying" rules (running as root, secrets in `ENV`, unpinned base images) are catching real security and reproducibility problems.

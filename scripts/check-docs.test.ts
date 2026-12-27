import { describe, expect, test } from "bun:test";

import { checkDoc } from "./check-docs";
import { readDocs } from "./docs-text";

const docs = readDocs();

test.each(docs.map((doc) => [doc.file, doc] as const))(
  "%s names only what the code has",
  (_file, doc) => {
    expect(checkDoc(doc)).toEqual([]);
  }
);

const bash = (command: string) => `\`\`\`bash\n${command}\n\`\`\``;

describe("checkDoc", () => {
  const FILE = "apps/web/content/docs/guides/new-guide.mdx";

  const problemsOf = (text: string, file = FILE) =>
    checkDoc({ file, text }).map((problem) => problem.slice(`${file}:`.length));

  test.each([
    [
      bash("npx @docker-doctor/cli@latest . --strict"),
      "2: docker-doctor  has no flag --strict",
    ],
    [
      bash("npx --yes @docker-doctor/cli . --fail-on warn"),
      '2: --fail-on does not take "warn"',
    ],
    [bash("npx docker-doctor scan"), '2: "scan" is not a command'],
    [
      bash("docker-doctor . --json out.json"),
      '2: "out.json" is an extra argument',
    ],
    [
      bash("docker-doctor rules list --json"),
      "2: docker-doctor rules list has no flag --json",
    ],
    [bash("docker-doctor rules explain no-root"), '2: "no-root" is not a rule'],
    [
      bash("docker-doctor install --agent claude cursor"),
      '2: "claude" is not an agent id',
    ],
    ["Pass `--fail-on=never`.", '1: --fail-on does not take "never"'],
    ["Pass `--quiet`.", "1: docker-doctor  has no flag --quiet"],
    ["Set `docker-doctor/no-root`.", '1: "no-root" is not a rule'],
    [
      "The rule `no-root-users` reports it.",
      '1: "no-root-users" is not a rule',
    ],
    [
      "```dockerfile\n# docker-doctor-ignore no-root-user, nope -- why\n```",
      '2: "nope" is not a rule',
    ],
    ["The scan exits with code `3`.", "1: the CLI never exits 3"],
    [
      "See [it](/docs/guides/nope).",
      "1: the site has no page /docs/guides/nope",
    ],
    [
      "See [it](/docs/reference/cli#exit-code).",
      "1: apps/web/content/docs/reference/cli.mdx has no heading #exit-code",
    ],
    ["See [it](#nope).", "1: this page has no heading #nope"],
    ["See [it](/leaderboards).", "1: the site has no page /leaderboards"],
    [
      "```yaml\n# $schema=https://docker-doctor.vercel.app/config.json\n```",
      "2: the site has no page /config.json",
    ],
    [
      "[kit](https://github.com/PunGrumpy/docker-doctor/tree/main/kits/nope)",
      "1: kits/nope does not exist",
    ],
    ["Run `bun run docs:rule`.", '1: there is no script "docs:rule"'],
  ])("reports the drift in %j", (text, problem) => {
    expect(problemsOf(text)).toEqual([problem]);
  });

  test("reports a repository path that is gone", () => {
    expect(
      problemsOf("Edit `scripts/nope.ts`.", ".github/CONTRIBUTING.md")
    ).toEqual(["1: scripts/nope.ts does not exist"]);
  });

  test.each([
    bash("npx --yes @docker-doctor/cli@latest . < /dev/null"),
    bash("score=$(npx @docker-doctor/cli@latest . --score)"),
    bash("docker-doctor . -j --fail-on none > report.json"),
    bash("npx @docker-doctor/cli@latest rules explain <rule>"),
    "```yaml\n- id: docker-doctor\n  name: docker-doctor\n```",
    "A folder `packages/docker-doctor/src` and `useradd --no-log-init`.",
    "See [it](/docs/reference/rules/no-root-user) and [all](/docs).",
  ])("accepts %j", (text) => {
    expect(problemsOf(text)).toEqual([]);
  });
});

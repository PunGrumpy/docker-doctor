import { describe, expect, test } from "bun:test";

import { parseDotEnv } from "../src/index";
import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { noUnsafeBuildFeatures } from "../src/rules/security";
import { runComposeFiles } from "../src/runners/compose-runner";
import type { Diagnostic, RuleSeverity } from "../src/types/index";

const FILE = "compose.yaml";
const DIGEST = `sha256:${"a".repeat(64)}`;

const findings = (
  files: Record<string, string>,
  rulesConfig?: Record<string, RuleSeverity>,
  env = ""
): Diagnostic[] =>
  [
    ...runComposeFiles(
      Object.entries(files).map(([file, yaml]) => ({
        compose: readComposeFile(yaml, file),
        dotenv: parseDotEnv(env),
        file,
        locate: createComposeLocator(yaml),
      })),
      { rulesConfig }
    ).values(),
  ]
    .flat()
    .filter(({ rule }) => rule === noUnsafeBuildFeatures.key);

const places = (files: Record<string, string>, env?: string): string[] =>
  findings(files, undefined, env).map(({ file, line }) => `${file}:${line}`);

const build = (settings: string, root = "services"): string =>
  `${root}:\n  web:\n    build:\n      context: .\n      ${settings}\n`;

const arg = (value: string): string =>
  build(`args:\n        BUILDKIT_SYNTAX: ${value}`);

describe("no-unsafe-build-features in the build of a service", () => {
  test.each([
    build("network: host"),
    build(`network: \${NET:-host}`),
    build("network: host", "jobs"),
    build("args: { BUILDKIT_SYNTAX: acme/frontend:1 }"),
    build("args: { BUILDKIT_SYNTAX: ghcr.io/docker/dockerfile:1 }"),
    build('args: ["BUILDKIT_SYNTAX= acme/frontend:1 cmdline"]'),
    build("args: [BUILDKIT_SYNTAX=acme/frontend:1]"),
    build("entitlements: [network.host, security.insecure]"),
    build(`entitlements: ["\${GRANT:-security.insecure}"]`),
    build("privileged: true"),
    build('privileged: "yes"'),
  ])("reports %p", (yaml) => {
    expect(places({ [FILE]: yaml })).toEqual([`${FILE}:5`]);
  });

  test.each([
    build("network: none"),
    build("network: default"),
    build("network: hosted"),
    build(`network: \${NET}`),
    build("network:"),
    build("args: { network: host }"),
    "services:\n  web:\n    build: .\n    network_mode: bridge\n",
    "services:\n  web:\n    provider: { type: x }\n    build: { context: ., network: host }\n",
    arg("docker/dockerfile:1"),
    arg("docker.io/docker/dockerfile-upstream:master"),
    arg(`acme/frontend@${DIGEST}`),
    arg('""'),
    arg(`\${FRONTEND}`),
    arg(`"acme/frontend:\${TAG}"`),
    build("args: [BUILDKIT_SYNTAX]"),
    build("args: { OTHER: acme/frontend:1 }"),
    build("entitlements: [device]"),
    build("entitlements:"),
    build("entitlements: [security.insecure.not]"),
    build("privileged: false"),
  ])("does not report %p", (yaml) => {
    expect(places({ [FILE]: yaml })).toEqual([]);
  });

  test("reports two ways to grant the same thing once", () => {
    expect(
      places({
        [FILE]: build(
          "privileged: true\n      entitlements: [security.insecure]"
        ),
      })
    ).toEqual([`${FILE}:6`]);
  });

  test("reads the .env file", () => {
    const yaml = build(`network: \${NET:-default}`);

    expect(places({ [FILE]: yaml })).toEqual([]);
    expect(places({ [FILE]: yaml }, "NET=host")).toEqual([`${FILE}:5`]);
  });

  test("takes the severity of the rule from the config", () => {
    const yaml = { [FILE]: build("network: host") };

    expect(findings(yaml)).toMatchObject([
      { category: "Security", severity: "warning" },
    ]);
    expect(
      findings(yaml, { [noUnsafeBuildFeatures.key]: "error" })
    ).toMatchObject([{ severity: "error" }]);
    expect(findings(yaml, { [noUnsafeBuildFeatures.key]: "off" })).toEqual([]);
  });

  test("reports a build that services share once", () => {
    const yaml = `services:
  a:
    build: &build
      context: .
      network: host
  b:
    build: *build
  c:
    extends: a
`;

    expect(places({ [FILE]: yaml })).toEqual([`${FILE}:5`]);
  });

  test.each(["compose.override.yaml", "compose.prod.yaml"])(
    "judges the build that %s leaves",
    (file) => {
      const plain = build("network: default");
      const host = build("network: host");

      expect(places({ [FILE]: plain, [file]: host })).toEqual([`${file}:5`]);
      expect(places({ [FILE]: host, [file]: build("pull: true") })).toEqual([
        `${FILE}:5`,
      ]);
    }
  );

  test("an override can take the setting away", () => {
    expect(
      places({
        [FILE]: build("network: host"),
        "compose.override.yaml": build("network: none"),
      })
    ).toEqual([]);
  });
});

const inline = (frontend: string, text: string): string =>
  `${arg(frontend)}      dockerfile_inline: "${text}"\n`;

const reading = (frontend: string) => () =>
  readComposeFile(inline(frontend, "stack: node"), FILE);

describe("BUILDKIT_SYNTAX and dockerfile_inline", () => {
  test("replaces the frontend that the text names", () => {
    const text = String.raw`# syntax=acme/frontend:1\nFROM a:1\nUSER b`;

    expect(places({ [FILE]: inline("docker/dockerfile:1", text) })).toEqual([]);
    expect(places({ [FILE]: inline(`\${F}`, text) })).toEqual([]);
    expect(places({ [FILE]: inline("other/frontend:1", text) })).toEqual([
      `${FILE}:6`,
    ]);
  });

  test("may read a text that the frontend of Docker refuses", () => {
    expect(reading("acme/buildpack:1")).not.toThrow();
    expect(reading(`\${FRONTEND}`)).not.toThrow();
    expect(reading("docker/dockerfile:1")).toThrow("cannot be read");
  });
});

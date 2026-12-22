import { describe, expect, test } from "bun:test";

import { readComposeIgnores } from "../src/parsers/compose-ignores";
import {
  createComposeLocator,
  parseCompose,
} from "../src/parsers/compose-parser";
import { applyIgnores } from "../src/runners/apply-ignores";
import { runComposeRules } from "../src/runners/compose-runner";
import { fingerprintDiagnostics } from "../src/runners/fingerprint";

const FILE = "compose.yaml";
const PRIVILEGED = "docker-doctor/no-privileged-service";

const scan = (yaml: string) =>
  applyIgnores(
    runComposeRules(
      parseCompose(yaml, FILE),
      FILE,
      undefined,
      undefined,
      createComposeLocator(yaml)
    ),
    new Map([[FILE, readComposeIgnores(yaml)]])
  ).diagnostics;

const linesOf = (yaml: string, rule: string) =>
  scan(yaml)
    .filter((diagnostic) => diagnostic.rule === rule)
    .map(({ line }) => line);

const verdictOf = (yaml: string) =>
  fingerprintDiagnostics(scan(yaml), { [FILE]: yaml }).map(
    ({ fingerprint, line, rule }) => ({ fingerprint, line, rule })
  );

// go-yaml, which reads the files for Compose, ends a line at each of these.
// `docker compose config` 2.40.3 prints `privileged: true` for every file
// below that sets it.
const BREAKS = [
  ["a carriage return", "\r"],
  ["a next line character", "\u0085"],
  ["a line separator", "\u2028"],
  ["a paragraph separator", "\u2029"],
] as const;

describe.each(BREAKS)("a Compose line that ends in %s", (_name, lineBreak) => {
  test("hides no setting behind a comment", () => {
    const yaml = `services:\n  web:\n    image: nginx:1.27 # pinned${lineBreak}    privileged: true\n`;

    expect(linesOf(yaml, PRIVILEGED)).toEqual([3]);
  });

  test("keeps the line numbers an editor shows below it", () => {
    const yaml = `services:\n  web:\n    image: nginx:1.27${lineBreak}    restart: always\n    privileged: true\n`;

    expect(linesOf(yaml, PRIVILEGED)).toEqual([4]);
  });

  test("can end the only line of the file", () => {
    const yaml = ["services:", "  web:", "    privileged: true", ""].join(
      lineBreak
    );

    expect(linesOf(yaml, PRIVILEGED)).toEqual([1]);
  });

  test("ends an ignore comment, which silences its own line only", () => {
    const ignored = `services:\n  web: # docker-doctor-ignore no-privileged-service${lineBreak}    privileged: true\n  db:\n    privileged: true\n`;

    const above = `services:\n  web:\n    # docker-doctor-ignore no-privileged-service${lineBreak}    privileged: true\n    cap_add: [ALL]\n`;

    expect(linesOf(ignored, PRIVILEGED)).toEqual([4]);
    expect(linesOf(above, PRIVILEGED)).toEqual([4]);
  });

  test("gives an error the line an editor shows", () => {
    const yaml = `services:${lineBreak}  web:${lineBreak}    image: a\n    image: b\n`;

    expect(() => parseCompose(yaml, FILE)).toThrow("at line 2, column 5");
  });
});

// Each pair of files is one file to Compose, and an editor may add or drop
// what they differ in when it saves.
test.each([
  ["a list", "services:\n  web:\n    cap_add:\n      - ALL"],
  ["a quoted value", 'services:\n  web:\n    privileged: "true"'],
  ["a flow mapping", "services: {web: {privileged: true}}"],
])("a carriage return after %s changes nothing", (_name, yaml) => {
  expect(verdictOf(`${yaml}\r`)).toEqual(verdictOf(`${yaml}\n`));
});

test.each([
  [
    "an indented mapping",
    "  name: app\n  services:\n    web:\n      privileged: true\n",
  ],
  ["a flow mapping", "{services: {web: {privileged: true}}}\n"],
  ["a comment", "# note\nservices:\n  web:\n    privileged: true\n"],
  [
    "an ignore comment",
    "# docker-doctor-ignore-file no-privileged-service\nservices:\n  web:\n    privileged: true\n",
  ],
])("a byte order mark before %s changes nothing", (_name, yaml) => {
  expect(verdictOf(`\uFEFF${yaml}`)).toEqual(verdictOf(yaml));
});

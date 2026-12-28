import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
  runComposeFiles,
} from "../src/index";
import type { Diagnostic } from "../src/types/index";

const FILE = "compose.yaml";
const COPY = "COPY . .";
const RUNS = ["RUN npm ci", "RUN b", "RUN c"];
const TEXT = ["FROM node:22-slim", COPY, ...RUNS].join("\n");
const NAMED_LINE_RE = /\bline (?<line>\d+)/u;

const RULES = new Set([
  "docker-doctor/minimize-layers",
  "docker-doctor/order-layers",
]);

const compose = (value: string): string =>
  `# a web app\nservices:\n  web:\n    build:\n      dockerfile_inline: ${value}\n`;

const block = (text: string): string =>
  text.replaceAll(/^(?=.)/gmu, " ".repeat(8));

const spaced = TEXT.replaceAll("\n", "\n\n");

const scan = (
  yaml: string,
  locate = createComposeLocator(yaml)
): Diagnostic[] =>
  [
    ...runComposeFiles([
      { compose: readComposeFile(yaml, FILE), file: FILE, locate },
    ]).values(),
  ]
    .flat()
    .filter(({ rule }) => RULES.has(rule))
    .toSorted((a, b) => a.rule.localeCompare(b.rule));

describe("the lines that a message about dockerfile_inline names", () => {
  test.each([
    ["a literal block", `|\n${block(TEXT)}`],
    ["a stripped literal block", `|-\n${block(TEXT)}`],
    ["a literal block that starts empty", `|\n\n${block(TEXT)}`],
  ])("are lines of the Compose file in %s", (_, value) => {
    const yaml = compose(value);
    const lines = yaml.split("\n");

    const named = scan(yaml).map(({ message }) =>
      lines[Number(NAMED_LINE_RE.exec(message)?.groups?.line) - 1]?.trim()
    );

    expect(named).toEqual([RUNS[0], COPY]);
  });

  test.each([
    ["double quotes", JSON.stringify(TEXT)],
    ["double quotes over many lines", `"\n${block(spaced)}"`],
    ["single quotes", `'${block(spaced).trimStart()}'`],
    ["a folded block", `>\n${block(spaced)}`],
    ["a plain text", block(spaced).trimStart()],
  ])("are left out in %s", (_, value) => {
    expect(scan(compose(value)).map(({ message }) => message)).toEqual([
      "Found 3 consecutive RUN instructions. Consider combining them into a single RUN layer.",
      "Running package installation command 'npm ci' after copying application files. This invalidates the cache on any code changes.",
    ]);
  });

  test("are left out when nobody knows where the text is", () => {
    const found = scan(compose(`|\n${block(TEXT)}`), () => 0);

    expect(found).toHaveLength(2);
    expect(found.every(({ message }) => !NAMED_LINE_RE.test(message))).toBe(
      true
    );
  });

  test("are counted from the text in the warning of a skipped one", () => {
    const warnings: string[] = [];

    const yaml = compose(
      JSON.stringify("# syntax=docker/dockerfile:1\nFROM a:1\nBOGUS x")
    ).replace(
      "    build:\n",
      "    build:\n      args: { BUILDKIT_SYNTAX: acme/frontend:1 }\n"
    );

    runComposeFiles(
      [
        {
          compose: readComposeFile(yaml, FILE),
          file: FILE,
          locate: createComposeLocator(yaml),
        },
      ],
      {},
      (message) => {
        warnings.push(message);
      }
    );

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      "cannot be read, counting its lines from 1: Unknown instruction: line 3 "
    );
  });
});

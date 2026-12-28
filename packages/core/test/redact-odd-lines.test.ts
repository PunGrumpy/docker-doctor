import { describe, expect, test } from "bun:test";

import { readDockerfileIgnores } from "../src/parsers/dockerfile-ignores";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactComposeLines } from "../src/rules/redact-compose";
import { redactSecretLines } from "../src/rules/redact-secrets";
import { applyIgnores } from "../src/runners/apply-ignores";
import { leastCpuMilliseconds } from "./cpu-time";

const FAKE_VALUE = "Fk3v4lu3Zq9";

const environment = (...lines: readonly string[]): string[] => [
  "services:",
  " a:",
  "  environment:",
  ...lines,
];

const inComment = (comment: string): string[] =>
  environment("  - A=b", ` # ${comment}`);

// What the frame shows of each line that it changes. Each `·` is where a password goes.
const changedLines = (
  redact: (lines: readonly string[]) => string[],
  written: readonly string[]
): string[] => {
  const lines = written.map((line) => line.replaceAll("·", FAKE_VALUE));

  return redact(lines).filter((line, index) => line !== lines[index]);
};

describe("the code frame of a Compose file hides", () => {
  test.each([
    [
      "a commented flag whose value holds a comment sign",
      inComment('run: app --password "two #·"'),
      [" # run: app --password ***"],
    ],
    [
      "a commented URL whose password holds a brace",
      inComment("[A=postgres://app:two{·@db/app]"),
      [" # [A=***@db/app]"],
    ],
  ])("%s", (_name, written, shown) => {
    expect(changedLines(redactComposeLines, written)).toEqual(shown);
  });
});

test("a token in a file whose lines end in a carriage return is hidden", () => {
  const line = `services:\r a:\r  environment:\r   - A=b # use ConnectionStrings__Default='Authorization: Bearer ${FAKE_VALUE}' here`;

  expect(redactComposeLines([line]).join("")).not.toContain(FAKE_VALUE);
});

const MARKER = "docker-doctor-ignore x -- ";

test("an ignore comment that repeats itself is read in a loop", () => {
  const comment = `# ${MARKER.repeat(24_000)}`;
  let shown: string[] = [];

  const milliseconds = leastCpuMilliseconds(() => {
    shown = redactSecretLines([`${comment}TOKEN=${FAKE_VALUE}`]);
  }, 1000);

  expect(shown).toEqual([`${comment}TOKEN=***`]);
  expect(milliseconds).toBeLessThan(1000);
});

test("the reason of a comment that repeats itself is read", () => {
  const content = [
    "FROM a",
    `# docker-doctor-ignore no-root-user -- ${MARKER.repeat(5000)}TOKEN=${FAKE_VALUE}`,
    "RUN ls",
  ].join("\n");

  const { suppressed } = applyIgnores(
    [
      {
        file: "Dockerfile",
        help: "",
        line: 3,
        message: "",
        rule: "docker-doctor/no-root-user",
        severity: "warning",
      },
    ],
    new Map([
      ["Dockerfile", readDockerfileIgnores(content, parseDockerfile(content))],
    ])
  );

  expect(JSON.stringify(suppressed)).not.toContain(FAKE_VALUE);
});

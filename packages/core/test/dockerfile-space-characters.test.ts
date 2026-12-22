import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactSecretLines } from "../src/rules/redact-secrets";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

// Every character Go's `unicode.IsSpace` accepts except the line feed, which
// ends a line. BuildKit trims an instruction and splits the pairs of an ENV
// with it. A lone carriage return is only a space, and so are U+2028 and
// U+2029, which end a line in JavaScript.
const SPACES = [
  0x09, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x16_80, 0x20_00, 0x20_0a, 0x20_28,
  0x20_29, 0x20_2f, 0x20_5f, 0x30_00,
].map((code) => ({
  name: `U+${code.toString(16).toUpperCase().padStart(4, "0")}`,
  space: String.fromCodePoint(code),
}));

const findingsOf = (lines: string[]): string[] =>
  runDockerfileRules(parseDockerfile(lines.join("\n")), "Dockerfile", []).map(
    ({ line, rule }) => `${line} ${rule}`
  );

const BASE = `FROM node:22@sha256:${"a".repeat(64)}`;
const SECRET = "2 docker-doctor/no-secrets-in-env";
const ROOT = "3 docker-doctor/no-root-user";

describe.each(SPACES)("$name in a Dockerfile", ({ space }) => {
  test("separates two ENV pairs", () => {
    expect(
      findingsOf([BASE, `ENV DB_PASSWORD=fakevalue1${space}LEVEL=2`])
    ).toContain(SECRET);
  });

  test("may stand in the value of the old ENV form", () => {
    expect(
      findingsOf([BASE, `ENV DB_PASSWORD fakevalue1${space}more`])
    ).toContain(SECRET);
  });

  test("may stand before and after an instruction", () => {
    expect(
      findingsOf([BASE, "USER node", `${space}USER root${space}`])
    ).toContain(ROOT);
  });

  test("leaves no secret in the code frame", () => {
    const frame = redactSecretLines([
      `ENV DB_PASSWORD=fakevalue1${space}LEVEL=2`,
      `ENV DB_PASSWORD fakevalue1${space}more`,
    ]);

    expect(frame.join("\n")).not.toContain("fakevalue1");
  });
});

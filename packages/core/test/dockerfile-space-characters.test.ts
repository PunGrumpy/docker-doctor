import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import { GO_SPACES } from "./go-spaces";

// BuildKit trims an instruction and splits the pairs of an ENV at these. A
// lone carriage return is only a space, and so are U+2028 and U+2029, which
// end a line in JavaScript. `\s` does not match U+0085.
const SPACES = GO_SPACES.filter(({ blank }) =>
  ["\r", " ", "\u0085", "\u2028", "\u2029"].includes(blank)
);

const findingsOf = (lines: string[]): string[] =>
  runDockerfileRules(parseDockerfile(lines.join("\n")), "Dockerfile", []).map(
    ({ line, rule }) => `${line} ${rule}`
  );

const BASE = `FROM node:22@sha256:${"a".repeat(64)}`;
const SECRET = "2 docker-doctor/no-secrets-in-env";
const ROOT = "3 docker-doctor/no-root-user";

describe.each(SPACES)("$code in a Dockerfile", ({ blank }) => {
  test("separates two ENV pairs", () => {
    expect(
      findingsOf([BASE, `ENV LEVEL=2${blank}DB_PASSWORD=fakevalue1`])
    ).toContain(SECRET);
  });

  test("may stand in the value of the old ENV form", () => {
    expect(
      findingsOf([BASE, `ENV DB_PASSWORD fakevalue1${blank}more`])
    ).toContain(SECRET);
  });

  test("may stand before and after an instruction", () => {
    expect(
      findingsOf([BASE, "USER node", `${blank}USER root${blank}`])
    ).toContain(ROOT);
  });
});

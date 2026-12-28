import { expect, test } from "bun:test";

import { readDockerfileIgnores } from "../src/parsers/dockerfile-ignores";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactSecretLines } from "../src/rules/redact-secrets";
import { applyIgnores } from "../src/runners/apply-ignores";
import { leastCpuMilliseconds } from "./cpu-time";

const FAKE_VALUE = "Fk3v4lu3Zq9";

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

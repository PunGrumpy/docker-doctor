import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  parseCompose,
} from "../src/parsers/compose-parser";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runComposeRules } from "../src/runners/compose-runner";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const scanDockerfile = (instruction: string) =>
  runDockerfileRules(
    parseDockerfile(`FROM node:22-slim\n${instruction}\n`),
    "Dockerfile",
    []
  );

const scanService = (setting: string) => {
  const yaml = `services:\n  web:\n    image: nginx:1.27\n    ${setting}\n`;

  return runComposeRules(
    parseCompose(yaml, "compose.yaml"),
    "compose.yaml",
    undefined,
    undefined,
    createComposeLocator(yaml)
  );
};

describe("a value written twice on one line", () => {
  test.each([
    ["no-secrets-in-env", "ENV TOKEN=fakevalue1 TOKEN=fakevalue2"],
    ["no-unsafe-build-features", "RUN --network=host --network=host make"],
    [
      "no-unsafe-build-features",
      "RUN --security=insecure --security=insecure make",
    ],
  ])("gives one %s finding for %s", (rule, instruction) => {
    const lines = scanDockerfile(instruction)
      .filter((diagnostic) => diagnostic.rule === `docker-doctor/${rule}`)
      .map(({ line }) => line);

    expect(lines).toEqual([2]);
  });

  test.each([
    ["no-privileged-service", "cap_add: [ALL, ALL]"],
    ["no-docker-socket-mount", 'volumes: ["/run:/a", "/run:/a"]'],
    ["no-broad-bind-mount", 'volumes: ["/etc:/a", "/etc:/a"]'],
    [
      "no-weakened-confinement",
      'security_opt: ["seccomp:unconfined", "seccomp:unconfined"]',
    ],
    ["undefined-model-reference", "models: [llm, llm]"],
    [
      "no-plaintext-secrets",
      "environment: [TOKEN=fakevalue1, TOKEN=fakevalue2]",
    ],
  ])("gives one %s finding for %s", (rule, setting) => {
    const lines = scanService(setting)
      .filter((diagnostic) => diagnostic.rule === `docker-doctor/${rule}`)
      .map(({ line }) => line);

    expect(lines).toEqual([4]);
  });
});

test("two values of one rule on a line are two findings", () => {
  const setting = 'security_opt: ["seccomp:unconfined", "apparmor:unconfined"]';

  const lines = scanService(setting)
    .filter(
      (diagnostic) =>
        diagnostic.rule === "docker-doctor/no-weakened-confinement"
    )
    .map(({ line }) => line);

  expect(lines).toEqual([4, 4]);
});

test("the same value on two lines is two findings", () => {
  const lines = scanService("cap_add:\n      - ALL\n      - ALL")
    .filter(
      (diagnostic) => diagnostic.rule === "docker-doctor/no-privileged-service"
    )
    .map(({ line }) => line);

  expect(lines).toEqual([5, 6]);
});

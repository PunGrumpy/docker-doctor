import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const rulesOf = (command: string): string[] =>
  runDockerfileRules(
    parseDockerfile(
      `FROM node:22.11.0-slim\nWORKDIR /app\nCOPY . .\nRUN ${command}\nUSER app\n`
    ),
    "Dockerfile",
    []
  ).map(({ rule }) => rule.replace("docker-doctor/", ""));

const expectSameRules = (command: string, rule: string, gaps: string[]) => {
  const rules = rulesOf(command);

  expect(rules).toContain(rule);

  for (const gap of gaps) {
    const spaced = command.replaceAll(" ", gap);

    expect({ rules: rulesOf(spaced), spaced }).toEqual({ rules, spaced });
  }
};

describe("the findings of a command do not depend on the blanks in it", () => {
  test.each([
    "npm install",
    "npm ci --omit=dev",
    "pnpm install",
    "yarn install",
    "bun install",
    "cargo fetch",
    "pip install -r requirements.txt",
    "pip3 install flask",
    "npm i",
    "go mod download",
    "bundle install",
  ])("order-layers: %s", (command) => {
    expectSameRules(command, "order-layers", ["  ", "\t", " \\\n  "]);
  });

  test.each([
    "npm run build",
    "yarn build",
    "bun run build",
    "cargo build",
    "go build ./...",
  ])("use-multi-stage: %s", (command) => {
    expectSameRules(command, "use-multi-stage", ["  ", "\t", " \\\n  "]);
  });

  test.each(["apk add", "apt-get install", "dnf install", "yum install"])(
    "sort-multiline-args: %s",
    (command) => {
      const list = "zsh\\\n curl";

      expectSameRules(`${command} ${list}`, "sort-multiline-args", [
        "  ",
        "\t",
      ]);
    }
  );
});

test.each([
  "yum -y install zsh \\\n curl",
  "apk --no-cache add zsh \\\n curl",
  "apk -U --no-cache add zsh \\\n curl",
  "apk add zsh \\\n curl && yum install make",
  "yum install zsh \\\n curl && apk add make",
])("an unsorted list is reported: %s", (command) => {
  expect(rulesOf(command)).toContain("sort-multiline-args");
});

test.each([
  "apk --no-cache del zsh \\\n curl",
  "apk --no-cache info zsh \\\n curl",
  "yum -y update zsh \\\n curl",
  "apk --version;git add zsh \\\n curl",
  "apk -q&&git add zsh \\\n curl",
  "yum --version;npm install zsh \\\n curl",
  "dnf -q|| npm install zsh \\\n curl",
])("a command that adds no package is not reported: %s", (command) => {
  expect(rulesOf(command)).not.toContain("sort-multiline-args");
});

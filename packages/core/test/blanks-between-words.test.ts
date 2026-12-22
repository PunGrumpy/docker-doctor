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

test.each(["yum -y install", "apk --no-cache add", "apk -U --no-cache add"])(
  "an option before the verb does not hide an unsorted list: %s",
  (command) => {
    expect(rulesOf(`${command} zsh \\\n curl`)).toContain(
      "sort-multiline-args"
    );
  }
);

import { expect, test } from "bun:test";

import { parseDockerfile } from "../src/index";
import { orderLayers, useMultiStage } from "../src/rules/performance";

// Every rule here reads `RUN ["npm", "ci"]` as it reads `RUN npm ci`. The shell
// form of each command is the proof that the case is one of the rule.
const installs = (run: string): number =>
  orderLayers.check(
    parseDockerfile(
      `FROM node:24-slim\nWORKDIR /app\nCOPY . .\nRUN ${run}\nCMD ["node", "."]\n`
    ),
    "Dockerfile"
  ).length;

const builds = (run: string): number =>
  useMultiStage.check(
    parseDockerfile(`FROM node:24\nWORKDIR /app\nCOPY . .\nRUN ${run}\n`),
    "Dockerfile"
  ).length;

const execForm = (command: string): string =>
  JSON.stringify(command.split(" "));

test.each([
  "npm ci",
  "npm install",
  "yarn install --immutable",
  "pnpm install",
  "pip install -r requirements.txt",
])("order-layers finds %s in both forms", (command) => {
  expect(installs(command)).toBe(1);
  expect(installs(execForm(command))).toBe(1);
  expect(installs(`["sh", "-c", ${JSON.stringify(command)}]`)).toBe(1);
});

test.each(["npm run build", "go build ./...", "cargo build --release"])(
  "use-multi-stage finds %s in both forms",
  (command) => {
    expect(builds(command)).toBe(1);
    expect(builds(execForm(command))).toBe(1);
  }
);

test.each([
  '["echo", "npm install"]',
  '["printf", "npm run build"]',
  '["npm", "start"]',
])("no rule finds a command in %s", (run) => {
  expect(installs(run)).toBe(0);
  expect(builds(run)).toBe(0);
});

test("a file of notes runs nothing, a script may", () => {
  expect(installs('echo "npm install refreshes it" > /app/NOTE')).toBe(0);
  expect(builds('echo "npm run build runs in CI" >> /app/NOTE.md')).toBe(0);
  expect(installs('echo "npm install" > /app/setup.sh')).toBe(1);
  expect(installs('echo "npm install" > /usr/local/bin/setup')).toBe(1);
  expect(installs('echo "npm install" > setup')).toBe(1);
});

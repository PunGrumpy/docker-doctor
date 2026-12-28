import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/index";
import { orderLayers, useMultiStage } from "../src/rules/performance";

const installs = (command: string): number =>
  orderLayers.check(
    parseDockerfile(`FROM base:1\nCOPY . .\nRUN ${command}\n`),
    "Dockerfile"
  ).length;

const builds = (command: string): number =>
  useMultiStage.check(
    parseDockerfile(`FROM base:1\nCOPY . .\nRUN ${command}\n`),
    "Dockerfile"
  ).length;

const execForm = (command: string): string =>
  JSON.stringify(command.split(" "));

describe("order-layers reads every spelling of an install", () => {
  test.each([
    "npm --no-audit ci --omit=dev",
    "npm --prefix /app install",
    "npm clean-install",
    "npm ic",
    "pnpm i --prod",
    "pnpm --filter api install",
    "yarn --cwd /app install",
    "bun i",
  ])("%s", (command) => {
    expect(installs(command)).toBe(1);
    expect(installs(execForm(command))).toBe(1);
    expect(installs(`sh -c "${command}"`)).toBe(1);
    expect(installs(`echo "${command}"`)).toBe(0);
  });

  test.each([
    "pnpm install -r --offline --prod",
    "npm ci --offline",
    "yarn --offline",
    "pip install --no-index --find-links=/wheels .",
    "pip install --no-index --find-links=/wheels -r requirements.txt",
    "pip3 install --no-index --find-links=/wheels flask",
  ])("but not one from a local store: %s", (command) => {
    expect(installs(command)).toBe(0);
    expect(installs(`${command} && npm ci`)).toBe(1);
  });

  test("a store that is only preferred is no local store", () => {
    expect(installs("npm ci --prefer-offline")).toBe(1);
  });

  test("a command inside of such an install may use the network", () => {
    expect(installs("pip install --no-index $(pip install a)")).toBe(1);
  });
});

describe("use-multi-stage reads every spelling of a build", () => {
  test.each([
    "npm run build",
    "npm run build:prod",
    "npm run build-storybook",
    "npm --silent run build",
    "npm run-script build",
    "yarn build",
    "yarn run build",
    "yarn --cwd /app build",
    "pnpm build",
    "pnpm --filter api build",
    "bun --cwd /app run build",
  ])("%s", (command) => {
    expect(builds(command)).toBe(1);
    expect(builds(execForm(command))).toBe(1);
    expect(builds(`echo "${command}"`)).toBe(0);
  });

  test.each([
    "npm run build-info",
    "npm run build-version",
    "yarn build-date",
    "pnpm run build-id",
    "npm run test build",
    "npm install build",
    "make --version",
    "make -v > /app/tools",
    "cmake --help",
  ])("but not %s", (command) => {
    expect(builds(command)).toBe(0);
  });

  test.each(["make", "make -j4 install", "cmake --build ."])(
    "%s builds",
    (command) => {
      expect(builds(command)).toBe(1);
    }
  );
});

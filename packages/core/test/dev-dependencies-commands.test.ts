import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/index";
import { avoidDevDependencies } from "../src/rules/image-size";
import { cpuMilliseconds } from "./cpu-time";

const count = (...lines: string[]): number =>
  avoidDevDependencies.check(
    parseDockerfile(["FROM node:24-slim", ...lines].join("\n")),
    "Dockerfile"
  ).length;

// Every way to write an install, and the option that keeps dev out of it.
const INSTALLS: [install: string, production: string][] = [
  ["npm ci", "--omit=dev"],
  ["npm ci", "--omit dev"],
  ["npm ci", "--production"],
  ["npm ci", "--only=prod"],
  ["npm clean-install", "--omit=dev"],
  ["npm ic", "--omit=dev"],
  ["npm i", "--omit=dev"],
  ["npm add", "--omit=dev"],
  ["npm --prefix /app ci", "--omit=dev"],
  ["npm -C /app --loglevel error ci", "--omit=dev"],
  ["npm ci --registry https://npm.example.com", "--omit=dev"],
  ["npm ci --no-audit false", "--omit=dev"],
  ["/usr/local/bin/npm ci", "--omit=dev"],
  ["yarn", "--production"],
  ["yarn install --frozen-lockfile", "--production=true"],
  ["yarn --cwd /app install", "--production"],
  ["pnpm install --frozen-lockfile", "--prod"],
  ["pnpm install", "--prod=true"],
  ["pnpm i", "-P"],
  ["pnpm -C /app install", "--prod"],
  ["pnpm --filter api... install", "--prod"],
  ["bun install", "--production"],
  ["bun i --cwd /app", "-p"],
];

const quoted = (words: string): string => JSON.stringify(words.split(" "));

describe("avoid-dev-dependencies reads the install", () => {
  test.each(INSTALLS)("%s, and %s", (install, option) => {
    const production = `${install} ${option}`;

    for (const wrap of [
      (command: string) => command,
      (command: string) => quoted(command),
      (command: string) => `sh -c "${command}"`,
      (command: string) => `["sh", "-c", "${command}"]`,
      (command: string) => `su node -c "${command}"`,
      (command: string) => `env CI=1 ${command}`,
      (command: string) => `CI=1 ${command} >/dev/null 2>&1`,
      (command: string) => `if [ -f lock ]; then ${command}; fi`,
      (command: string) => `(cd /srv && ${command})`,
    ]) {
      expect(count(`RUN ${wrap(install)}`)).toBe(1);
      expect(count(`RUN ${wrap(production)}`)).toBe(0);
    }
  });

  test.each([
    "npm install express",
    "npm install -- express",
    "npm --prefix /app install express",
    "npm install --global pnpm",
    "npm i --location global pnpm",
    "npm install --package-lock-only",
    "npm ci --help",
    "npm run ci",
    "npm --prefix ci run build",
    "pnpm install --lockfile-only",
    "pnpm add express",
    "yarn --version",
    "yarn --cwd install build",
    'echo "npm ci"',
  ])("and not %s", (command) => {
    expect(count(`RUN ${command}`)).toBe(0);
  });
});

describe("avoid-dev-dependencies follows what happens to node_modules", () => {
  test.each([
    "npm ci && npm test && npm ci --omit=dev",
    "npm ci && npm install --omit=dev",
    "cd client && npm ci && npm ci --omit=dev",
    "npm --prefix client ci && cd client && npm ci --omit=dev",
    "cd client && npm ci && cd .. && npm prune --omit=dev --prefix client",
    "yarn install && yarn build && yarn install --production",
    "yarn && yarn workspaces focus --all --production",
    "pnpm install && pnpm prune --prod",
    "npm ci && npm run build && rm -rf node_modules",
    "npm ci && npm run build && rm -r -f ./node_modules/",
    "npm ci && npm run build && rm -rf /app/node_modules",
    "npm ci && npm run build && rm -rf node_modules/*",
    "cd client && npm ci && npm run build && cd .. && rm -rf client",
    "cd /src && npm ci && npm run build && cd / && rm -rf /src",
    "cd /a && npm ci && cd / && cd - && rm -rf node_modules",
    "cd /a && npm ci && pushd /b && popd && rm -rf node_modules",
    "npm ci && find . -name node_modules -prune -exec rm -rf {} +",
    "build() { npm ci; }; clean() { rm -rf node_modules; }; build; clean",
  ])("%s is clean", (command) => {
    expect(count(`RUN ${command}`)).toBe(0);
  });

  test.each([
    "npm ci --omit=dev && npm ci",
    "rm -rf node_modules && npm ci",
    "npm ci && rm -rf /tmp/* /root/.npm",
    "npm ci && rm -rf node_modules/.cache",
    "npm ci && rm -f node_modules",
    "npm ci && (cd client && npm ci --omit=dev)",
    "npm ci && cd client && npm ci --omit=dev",
    "npm ci && rm -rf client/node_modules",
    "npm ci && npm prune",
    "npm ci && npm prune --omit=dev --dry-run",
    "npm ci && npm prune -- --omit=dev",
    "npm --logs-dir /tmp/logs ci",
    "npm --ignore-scripts true ci",
    'if [ "$DEV" ]; then npm ci; else npm ci --omit=dev; fi',
    'case "$DEV" in 1) npm ci ;; *) npm ci --omit=dev ;; esac',
    'if [ "$DEV" ]; then npm ci; else rm -rf node_modules; fi',
  ])("%s is reported", (command) => {
    expect(count(`RUN ${command}`)).toBe(1);
  });

  test("a prune behind the branches reaches both", () => {
    expect(
      count(
        "RUN if [ -f a ]; then npm ci; else npm install; fi; npm prune --omit=dev"
      )
    ).toBe(0);
  });
});

describe("avoid-dev-dependencies knows the settings of a RUN", () => {
  test.each([
    `ENV NODE_ENV=\${NODE_ENV:-production}`,
    "ARG NODE_ENV=production\nENV NODE_ENV=$NODE_ENV",
    `ARG MODE=production\nENV NODE_ENV=\${MODE}`,
    "ENV MODE=production\nENV NODE_ENV $MODE",
    "ARG OMIT=dev\nENV NPM_CONFIG_OMIT=$OMIT",
    "RUN npm config set omit dev",
    "RUN npm config set omit=dev",
    "RUN npm config set production true -g",
    "RUN npm set omit dev",
  ])("%s", (setting) => {
    expect(count(setting, "RUN npm ci")).toBe(0);
    expect(count(setting, "RUN npm ci --include=dev")).toBe(1);
    expect(count(setting, "FROM node:24-slim", "RUN npm ci")).toBe(1);
  });

  test("a stage has the settings of the one it builds on", () => {
    expect(
      count(
        "ENV MODE=production",
        "FROM node:24-slim AS base",
        "ENV MODE=production",
        "RUN npm config set omit dev",
        "FROM base",
        "RUN npm ci"
      )
    ).toBe(0);
  });

  test("the environment outranks a .npmrc", () => {
    expect(
      count(
        "ENV npm_config_include=dev",
        "RUN npm config set omit dev",
        "RUN npm ci"
      )
    ).toBe(1);
  });

  test("an export stays in its subshell", () => {
    expect(count("RUN export NODE_ENV=production && npm ci")).toBe(0);
    expect(count("RUN (export NODE_ENV=production); npm ci")).toBe(1);
  });

  test("yarn --production=false installs dev in a production environment", () => {
    expect(
      count("ENV NODE_ENV=production", "RUN yarn install --production=false")
    ).toBe(1);
  });
});

const repeat = (times: number, text: (index: number) => string): string =>
  Array.from({ length: times }, (_, index) => text(index)).join("");

const LONG_FILES: [name: string, file: string][] = [
  ["a directory deeper each time", repeat(14_000, () => "cd a; npm ci; ")],
  ["an install and a deletion", repeat(11_000, () => "npm ci; rm -rf a; ")],
  [
    "a deletion for each of many directories",
    repeat(2500, (index) => `npm --prefix /a${index} ci; rm -rf b; `),
  ],
  [
    "an if for each install",
    repeat(5000, () => "if a; then npm ci; else npm ci; fi; "),
  ],
  [
    "an if in each else",
    repeat(5000, () => "if a; then npm --prefix $a ci; else "),
  ],
  [
    "a stage on each stage",
    `true\nFROM a AS s0\n${repeat(
      4999,
      (index) =>
        `FROM s${index} AS s${index + 1}\nENV A${index}=$NODE_ENV$B\nRUN npm ci\n`
    )}`,
  ],
];

test.each(LONG_FILES)(
  "avoid-dev-dependencies reads %s in linear time",
  (_, file) => {
    const milliseconds = cpuMilliseconds(() => {
      count(`RUN ${file}`);
    });

    expect(
      milliseconds,
      "The rule in src/rules/dev-dependencies.ts takes too long on this file. Look for a step that reads all earlier commands again for each command."
    ).toBeLessThan(3000);
  },
  60_000
);

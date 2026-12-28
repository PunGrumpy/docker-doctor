import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { orderLayers } from "../src/rules/performance";

const count = (...lines: string[]): number =>
  orderLayers.check(
    parseDockerfile(["FROM debian:12-slim", ...lines].join("\n")),
    "Dockerfile"
  ).length;

const afterCopy = (run: string): number => count("COPY . .", `RUN ${run}`);

const quoted = (words: string): string => JSON.stringify(words.split(" "));

const NPM_INSTALLS = [
  "npm ci",
  "npm i",
  "npm install",
  "pnpm i",
  "pnpm install",
  "yarn install",
];

const OTHER_INSTALLS = [
  "bun i",
  "bun install",
  "bundle install",
  "cargo fetch",
  "go mod download",
  "pip install",
  "pip3 install",
];

// Each was run and installed nothing, but for `bundle`, whose code says so.
const HELP = [
  ...NPM_INSTALLS.flatMap((install) =>
    ["--help", "-h", "--version"].map((option) => `${install} ${option}`)
  ),
  ...OTHER_INSTALLS.flatMap((install) =>
    ["--help", "-h"].map((option) => `${install} ${option}`)
  ),
];

describe("order-layers: an install that only prints its help", () => {
  test.each(HELP)("RUN %s is not reported", (help) => {
    for (const run of [
      help,
      quoted(help),
      `cd app && ${help}`,
      `sudo ${help} 2>&1`,
      `if true; then ${help}; fi`,
      `${help} flask`,
    ]) {
      expect(afterCopy(run)).toBe(0);
    }
  });

  test.each([
    // These two install all the same.
    "bun install --version",
    "pip install --version flask",
    "pip3 install --version flask",
    // `-v` asks for more output.
    "pip install -v flask",
    // npm reads the value of a switch, and no option behind `--`.
    "npm ci --help=false",
    "npm ci --help false",
    "npm ci -- --help",
    "cargo fetch -- --help",
    "pip install -- --help",
    "npm ci --help && npm ci",
    "npm ci --help; pip install flask",
    "npm ci --help & npm ci",
    "npm ci --help $(npm ci)",
    "npm ci # --help",
    'sh -c "npm ci --help && npm ci"',
    "<<EOF\ncd app; pip install --help\npip install flask\nEOF",
    "helper --help; npm ci",
    'helper --help "npm install"',
  ])("RUN %s is reported", (run) => {
    expect(afterCopy(run)).toBe(1);
  });

  test.each(["pip", "pip3"])(
    "RUN %s install --help fills no cache for the project behind the copy",
    (pip) => {
      expect(
        count(`RUN ${pip} install --help`, "COPY . .", `RUN ${pip} install .`)
      ).toBe(1);
    }
  );
});

import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runCommandWords } from "../src/parsers/run-commands";
import { avoidDevDependencies } from "../src/rules/image-size";

const wordsOf = (run: string): string[][] =>
  runCommandWords(parseDockerfile(`FROM node:24-slim\nRUN ${run}`)[1]);

const devFindings = (run: string): number =>
  avoidDevDependencies.check(
    parseDockerfile(`FROM node:24-slim\nRUN ${run}`),
    "Dockerfile"
  ).length;

// What GNU env 9.7 runs for each.
const INSTALLS = [
  `env -S 'npm ci'`,
  `env -S "npm ci"`,
  `env -S'npm ci'`,
  `env --split-string='npm ci'`,
  `env --split-string 'npm ci'`,
  `env -iS 'npm ci'`,
  `env -ivS'npm ci'`,
  `env -S 'A=1 npm ci'`,
  `env -S '-i -u HOME A=1 npm ci'`,
  "env -S npm ci",
  `env -u NAME -S 'npm ci'`,
  `A=1 /usr/bin/env -S 'sudo -E npm ci'`,
  `if true; then env -S 'npm ci'; fi`,
  `sh -c "env -S 'npm ci'"`,
  '["env", "-S", "npm ci"]',
  `env -S 'sh -c "npm ci"'`,
  `env -S 'bash -e' <<EOF\nnpm ci\nEOF`,
  "env -u NAME npm ci",
  "env -a NAME npm ci",
  "env --argv0 NAME npm ci",
  "env --argv0=NAME npm ci",
  "env -a NAME -S 'npm ci'",
  "env -uS npm ci",
  "env -C /dir npm ci",
  "env --chdir=/dir npm ci",
];

describe("env -S", () => {
  test.each(INSTALLS)("RUN %s installs", (run) => {
    expect(wordsOf(run)).toContainEqual(["npm", "ci"]);
    expect(devFindings(run)).toBe(1);
  });

  test("keeps the words behind the string and the quotes in it", () => {
    expect(wordsOf(`env -S 'npm ci' --omit=dev`)).toEqual([
      ["npm", "ci", "--omit=dev"],
    ]);
    expect(wordsOf(`env -S 'echo "a b" c'`)).toEqual([["echo", "a b", "c"]]);
    expect(devFindings(`env -S 'npm ci' --omit=dev`)).toBe(0);
  });

  test.each(["env -S", "env -S ''", "env -S 'A=1'", "env -S '-i'"])(
    "RUN %s runs nothing",
    (run) => {
      expect(wordsOf(run)).toEqual([[]]);
    }
  );

  test("is no option of a program or of another wrapper", () => {
    expect(wordsOf("sudo -S npm ci")).toEqual([["npm", "ci"]]);
    expect(wordsOf("npm -S 'a b'")).toEqual([["npm", "-S", "a b"]]);
  });
});

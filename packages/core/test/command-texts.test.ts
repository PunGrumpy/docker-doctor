import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { orderLayers, useMultiStage } from "../src/rules/performance";
import { createRandom } from "./random";

const count = (...lines: string[]): number =>
  orderLayers.check(
    parseDockerfile(["FROM debian:12-slim", ...lines].join("\n")),
    "Dockerfile"
  ).length;

const afterCopy = (run: string): number => count("COPY . .", `RUN ${run}`);

const afterInstall = (run: string): number =>
  count("RUN pip install -r requirements.txt", "COPY . .", `RUN ${run}`);

const heredoc = (...lines: string[]): string =>
  ["<<EOF", ...lines, "EOF"].join("\n");

// Each runs one script that a shell reads.
const SPELLINGS = {
  exec: (script) => JSON.stringify(["/bin/bash", "-ec", script]),
  heredoc: (script) => heredoc("set -e", script, "true"),
  "heredoc of a shell": (script) =>
    ["bash -e <<'EOF'", ...script.split("; "), "EOF"].join("\n"),
  "sh -c": (script) => `sh -c '${script}'`,
  "sh -c in a sh -c": (script) => `sh -c "sh -c '${script}'"`,
  "su -c": (script) => `true && su app -c "${script}"`,
  "sudo sh -c": (script) => `sudo -E sh -c "${script}"`,
} satisfies Record<string, (script: string) => string>;

const COMMANDS = [
  "cargo fetch",
  "cd app",
  "npm ci --help",
  "npm ci",
  "npm i",
  "pip install --no-deps .",
  "pip install .",
  "pip install flask",
  "pip3 install --help",
  "pip3 install .",
  "pnpm install --offline",
  "true",
  "yarn",
];

const SEEDS = Array.from({ length: 400 }, (_, seed) => seed + 1);

test("a script is read the same however the RUN starts its shell", () => {
  const counts = new Set<number>();

  for (const seed of SEEDS) {
    const random = createRandom(seed);

    const pick = <T>(items: readonly T[]): T =>
      items[Math.floor(random() * items.length)];

    const script = Array.from({ length: 1 + Math.floor(random() * 3) }, () =>
      pick(COMMANDS)
    ).reduce((text, command) => text + pick([" && ", " || ", "; "]) + command);

    const check = pick([afterCopy, afterInstall]);
    const expected = check(script);

    counts.add(expected);

    for (const [name, spell] of Object.entries(SPELLINGS)) {
      const run = spell(script);

      expect({ count: check(run), name, run, seed }).toEqual({
        count: expected,
        name,
        run,
        seed,
      });
    }
  }

  expect(counts).toEqual(new Set([0, 1]));
});

const builds = (run: string): number =>
  useMultiStage.check(parseDockerfile(`FROM node:24\nRUN ${run}`), "Dockerfile")
    .length;

describe("the lines of a heredoc are commands of their own", () => {
  test.each([
    heredoc("pip install .", "echo done"),
    heredoc("pip install . || true", "# npm ci comes later", "echo done"),
    heredoc("npm() { true; }", "echo a \\", "  b", "pip install \\", "  ."),
  ])("RUN %j is not reported", (run) => {
    expect(afterInstall(run)).toBe(0);
  });

  test.each([
    heredoc("pip install --help", "pip install flask"),
    heredoc("pnpm install --offline", "npm ci"),
    heredoc("npm \\", "  ci"),
    heredoc("echo # it's", "npm ci"),
    heredoc("cat <<X", "npm ci", "X"),
    "cat <<EOF > /setup.sh\nnpm ci\nEOF",
    "python3 <<EOF\nrun('npm ci --help')\nEOF",
  ])("RUN %j is reported", (run) => {
    expect(afterInstall(run)).toBe(1);
  });

  test("two lines make no build", () => {
    expect(builds(heredoc("yarn", "build --version"))).toBe(0);
    expect(builds(heredoc("yarn", "yarn build"))).toBe(1);
  });
});

test("cmd reads no quotes as a shell does", () => {
  const run = `RUN sh -c 'pip install --no-deps . || true'`;

  expect(count("COPY . .", run)).toBe(0);
  expect(count('SHELL ["cmd", "/C"]', "COPY . .", run)).toBe(1);
});

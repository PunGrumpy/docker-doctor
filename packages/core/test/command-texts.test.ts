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

const builds = (run: string): number =>
  useMultiStage.check(parseDockerfile(`FROM node:24\nRUN ${run}`), "Dockerfile")
    .length;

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

const pickerOf = (seed: number) => {
  const random = createRandom(seed);

  return <T>(items: readonly T[]): T =>
    items[Math.floor(random() * items.length)];
};

test("a script is read the same however the RUN starts its shell", () => {
  const counts = new Set<number>();

  for (const seed of SEEDS) {
    const pick = pickerOf(seed);

    const script = Array.from({ length: pick([1, 2, 3]) }, () =>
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

describe("the lines of a heredoc are commands of their own", () => {
  test.each([
    heredoc("pip install .", "echo done"),
    heredoc("pip install . || true", "# npm ci comes later", "echo done"),
    "cat <<EOF > /setup.sh\npip install \\\n  --no-index a\nEOF",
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
    "cat <<EOF > /setup.sh\nnpm ci --help\nnpm i\nEOF",
    "cat <<EOF > /setup.sh\nyarn install --offline\nyarn\nEOF",
    "cat <<EOF > /setup.sh\npip install --no-index a\npip install b\nEOF",
    "cat <<EOF > /setup.sh\nset -e; pnpm install --offline\nnpm ci\nEOF",
    "(bash -e) <<EOF\npnpm install --offline\nnpm ci\nEOF",
    // `&` ends a command as `;` does.
    heredoc("pnpm install --offline & pip install flask"),
    "pnpm install --offline & pip install flask 2>&1",
  ])("RUN %j is reported", (run) => {
    expect(afterInstall(run)).toBe(1);
  });

  test("two lines make no build", () => {
    expect(builds(heredoc("yarn", "build --version"))).toBe(0);
    expect(builds(heredoc("yarn", "yarn build"))).toBe(1);
  });
});

// Each takes the name of the heredoc that it is attached to.
const READERS = {
  "a file": (name) => `cat <<${name} > /${name}.sh`,
  "a file that a shell runs": (name) => `cat <<'${name}' | sh`,
  "a shell": (name) => `bash -e <<${name}`,
  "a shell behind it": (name) => `<<"${name}" sudo sh`,
  "a shell in brackets": (name) => `(sh) <<${name}`,
  "a shell on a descriptor": (name) => `3<<${name} sh /dev/fd/3`,
} satisfies Record<string, (name: string) => string>;

const NAMES = ["ONE", "TWO", "THREE"];

const runOf = (parts: { header: string; body: string }[]): string =>
  [
    parts.map(({ header }) => header).join(""),
    ...parts.map((part) => part.body),
  ].join("\n");

test("each heredoc of a RUN is read as the one of its own command", () => {
  const counts = new Set<number>();

  for (const seed of SEEDS) {
    const pick = pickerOf(seed);

    const parts = NAMES.slice(0, pick([2, 3])).map((name) => ({
      body: [
        ...Array.from({ length: pick([1, 2, 3]) }, () =>
          pick([...COMMANDS, "npm run build", 'echo "it\'s"', "# it's npm"])
        ),
        name,
      ].join("\n"),
      header: pick(Object.values(READERS))(name),
    }));

    const joined = parts.map((part, index) => ({
      ...part,
      header:
        index === 0 ? part.header : pick([" && ", " | ", " ; "]) + part.header,
    }));

    for (const check of [afterCopy, afterInstall, builds]) {
      const expected = Math.max(...parts.map((part) => check(runOf([part]))));
      const run = runOf(joined);

      counts.add(expected);
      expect({ count: check(run), run, seed }).toEqual({
        count: expected,
        run,
        seed,
      });
    }
  }

  expect(counts).toEqual(new Set([0, 1]));
});

describe("two heredocs on the stdin of one command", () => {
  test.each([
    "bash <<ONE <<TWO\nnpm ci\nONE\ntrue\nTWO",
    "bash <<'ONE' <<TWO\necho $(npm ci)\nONE\ntrue\nTWO",
  ])("the first of RUN %j runs nothing", (run) => {
    expect(afterCopy(run)).toBe(0);
  });

  test.each([
    "bash <<ONE <<TWO\ntrue\nONE\nnpm ci\nTWO",
    "bash <<ONE <<TWO\necho $(npm ci)\nONE\ntrue\nTWO",
    "bash 3<<ONE <<TWO\nnpm ci\nONE\nsh /dev/fd/3\nTWO",
  ])("RUN %j installs", (run) => {
    expect(afterCopy(run)).toBe(1);
  });
});

test("cmd reads no quotes as a shell does", () => {
  const run = `RUN sh -c 'pip install --no-deps . || true'`;

  expect(count("COPY . .", run)).toBe(0);
  expect(count('SHELL ["cmd", "/C"]', "COPY . .", run)).toBe(1);
});

test("a heredoc of cmd is searched line by line", () => {
  const run = "RUN <<EOF\nnpm ci --help\nEOF";

  expect(count("COPY . .", run)).toBe(0);
  expect(count('SHELL ["cmd", "/C"]', "COPY . .", run)).toBe(1);
});

test("the closing line of one heredoc is no line of the next", () => {
  const run = "cat <<yarn > /notes && sh <<B\nhello\nyarn\necho done\nB";

  expect(afterCopy(run)).toBe(0);
});

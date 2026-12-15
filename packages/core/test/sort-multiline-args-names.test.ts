import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { sortMultilineArgs } from "../src/rules/best-practices";

const reports = (run: readonly string[]): boolean =>
  sortMultilineArgs.check(
    parseDockerfile(["FROM debian:12-slim", ...run].join("\n")),
    "Dockerfile"
  ).length > 0;

const APT = "RUN apt-get install -y --no-install-recommends";
const CLEANUP = "  && rm -rf /var/lib/apt/lists/*";

describe("sort-multiline-args asks only when the packages span lines", () => {
  test.each([
    {
      name: "all packages on the install line",
      run: [`${APT} git curl \\`, CLEANUP],
    },
    {
      name: "all packages on one continued line",
      run: [`${APT} \\`, "  git curl \\", CLEANUP],
    },
    {
      name: "a heredoc command on one line",
      run: ["RUN <<EOF", "apt-get install -y git curl", "echo \\", "ok", "EOF"],
    },
  ])("$name is clean", ({ run }) => {
    expect(reports(run)).toBe(false);
  });

  test.each([
    {
      name: "a list that starts on the install line",
      run: [`${APT} git \\`, "  curl \\", CLEANUP],
    },
    {
      name: "a list that wraps after two packages",
      run: [`${APT} \\`, "  git curl \\", "  tmux \\", CLEANUP],
    },
  ])("$name is reported", ({ run }) => {
    expect(reports(run)).toBe(true);
  });
});

describe("sort-multiline-args compares package names without versions", () => {
  test.each([
    {
      command: "apt-get install -y",
      packages: ["python3=3.11.*", "python3-pip=23.*"],
    },
    { command: "apt-get install -y", packages: ["curl=2", "curl=1"] },
    { command: "apk add", packages: ["nodejs~20", "nodejs-current", "npm"] },
    { command: "apk add", packages: ["nodejs>18", "nodejs-current", "npm"] },
    { command: "apk add", packages: ["nodejs<21", "nodejs-current", "npm"] },
    { command: "apk add", packages: ["curl", "'nodejs>18'", '"npm"'] },
  ])("$command $packages is clean", ({ command, packages }) => {
    expect(reports([`RUN ${command} \\`, packages.join(" \\\n")])).toBe(false);
  });

  test.each([
    {
      command: "apt-get install -y",
      packages: ["python3-pip=23.*", "python3=3.11.*"],
    },
    { command: "apk add", packages: ["npm", "nodejs~20"] },
    { command: "apk add", packages: ["npm", "nodejs>18"] },
    { command: "apk add", packages: ["npm", "'nodejs>18'"] },
  ])("$command $packages is reported", ({ command, packages }) => {
    expect(reports([`RUN ${command} \\`, packages.join(" \\\n")])).toBe(true);
  });
});

test("sort-multiline-args reads a 200,000 character list in linear time", () => {
  const run = [`${APT} \\`, `${"curl=1 \\\n".repeat(22_000)}curl`];

  const start = performance.now();
  const reported = reports(run);
  const elapsed = performance.now() - start;

  expect(reported).toBe(false);
  expect(elapsed).toBeLessThan(1000);
});

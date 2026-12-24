import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import { cpuNow } from "./cpu-time";

const OPENERS = 40_000;

// A 200,000 character RUN line of empty heredocs before the script on stdin,
// as a hostile pull request could write it.
const hostile = (opener: string): string =>
  [
    "FROM debian:12-slim",
    `RUN sh ${opener.repeat(OPENERS)}<<EOF`,
    ...Array.from({ length: OPENERS }, () => "A"),
    "apt-get install curl",
    "EOF",
    "USER app",
  ].join("\n");

// The bound sits between the two versions on any machine: the code before
// took 26 to 38 seconds on a fast machine, and this code takes about one.
// Bun's default timeout of 5 seconds is too close to a slow CI runner.
const LIMIT_MS = 8000;
const TIMEOUT_MS = 60_000;

describe("scan time on a RUN with many heredocs", () => {
  test.each(["3<<A ", "<<A "])(
    "reads the script after %s repeated 40,000 times quickly",
    (opener) => {
      const content = hostile(opener);
      const start = cpuNow();

      const rules = runDockerfileRules(
        parseDockerfile(content),
        "Dockerfile",
        []
      ).map(({ line, rule }) => `${line} ${rule}`);

      const elapsed = cpuNow() - start;

      expect(rules).toContain("2 docker-doctor/clean-package-cache");
      expect(elapsed).toBeLessThan(LIMIT_MS);
    },
    TIMEOUT_MS
  );
});

// Each opener is matched only with the shell in its own command, so many
// openers beside many `sh /dev/fd/N` commands take linear time.
const DESCRIPTOR_COMMANDS = 20_000;

describe("scan time on a RUN with many descriptor heredocs", () => {
  test(
    "matches 20,000 openers with 20,000 sh /dev/fd/4 commands quickly",
    () => {
      const content = [
        "FROM debian:12-slim",
        `RUN ${"3<<E ".repeat(DESCRIPTOR_COMMANDS)}${"sh /dev/fd/4 && ".repeat(DESCRIPTOR_COMMANDS)}true`,
        ...Array.from({ length: DESCRIPTOR_COMMANDS }, () => "E"),
        "USER app",
      ].join("\n");

      const start = cpuNow();

      const rules = runDockerfileRules(
        parseDockerfile(content),
        "Dockerfile",
        []
      ).map(({ rule }) => rule);

      const elapsed = cpuNow() - start;

      expect(rules).not.toContain("docker-doctor/clean-package-cache");
      expect(elapsed).toBeLessThan(LIMIT_MS);
    },
    TIMEOUT_MS
  );
});

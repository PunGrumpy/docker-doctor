import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CLI = path.join(import.meta.dir, "..", "dist", "cli.mjs");
const RUN_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = 30_000;

let temp = "";
let project = "";

beforeAll(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-stop-report-"));
  project = path.join(temp, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(
    path.join(project, "Dockerfile"),
    'FROM alpine:latest\nCMD ["sh"]\n'
  );
});

afterAll(() => {
  fs.rmSync(temp, { force: true, recursive: true });
});

// Raises a signal in the main thread before one step of a report, and names the
// steps it sees.
const stopAt = (stop: string): string => `
  const { writeSync } = require("node:fs");
  const { isMainThread } = require("node:worker_threads");

  const watch = (object, method, name, isStep) => {
    const original = object[method];

    object[method] = function (...args) {
      if (isStep(...args)) {
        writeSync(2, name + "\\n");

        if (name === ${JSON.stringify(stop)}) {
          process.kill(process.pid, "SIGINT");
        }
      }

      return original.apply(this, args);
    };
  };

  if (isMainThread) {
    watch(Date.prototype, "toISOString", "report", () => true);
    watch(JSON, "stringify", "text", (value) => value?.diagnostics);
    watch(process.stdout, "write", "finding", (text) => text.includes("Help:"));
  }
`;

describe.skipIf(process.platform === "win32")("a signal at a report", () => {
  test.each([
    ["--json", "report", ["report"]],
    ["--json", "text", ["report", "text"]],
    ["--verbose", "finding", ["finding"]],
  ])(
    "ends %s after the step %p",
    async (flag, stop, steps) => {
      const preload = path.join(temp, `stop-at-${stop}.cjs`);
      fs.writeFileSync(preload, stopAt(stop));

      const proc = Bun.spawn(
        ["node", "--require", preload, CLI, flag, project],
        { stderr: "pipe", stdout: "pipe", timeout: RUN_TIMEOUT_MS }
      );

      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);

      expect(stderr.trim().split("\n")).toEqual(steps);
      expect(stdout).not.toContain('"diagnostics"');
      expect(proc.exitCode).toBe(130);
    },
    TEST_TIMEOUT_MS
  );
});

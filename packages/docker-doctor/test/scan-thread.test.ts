import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Runs the built CLI, also with another file in the place of its thread.

const DIST = path.join(import.meta.dir, "..", "dist");
const RUN_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = 30_000;

// `bunx` runs the CLI with Bun where Node is not installed.
const RUNTIMES = [
  ["Node", { exe: "node", preload: "--require" }],
  ["Bun", { exe: process.execPath, preload: "--preload" }],
] as const;

let temp = "";
let project = "";

beforeAll(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-scan-thread-"));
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

const run = async (exe: string, args: string[]) => {
  const proc = Bun.spawn([exe, ...args], {
    env: { ...process.env, NO_COLOR: "1" },
    stderr: "pipe",
    stdout: "pipe",
    timeout: RUN_TIMEOUT_MS,
  });

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { code: proc.exitCode, signal: proc.signalCode, stderr, stdout };
};

const scanWithThread = async (
  exe: string,
  thread: string,
  args: string[],
  runtimeArgs: string[] = []
) => {
  const copy = fs.mkdtempSync(path.join(temp, "dist-"));
  fs.cpSync(DIST, copy, { recursive: true });
  fs.writeFileSync(path.join(copy, "scan-worker.mjs"), thread);
  const cli = path.join(copy, "cli.mjs");

  return await run(exe, [...runtimeArgs, cli, ...args, project]);
};

// Loaded before the CLI. Every wait then takes a hundredth of its time.
const HURRY = `
  const { setTimeout } = globalThis;

  globalThis.setTimeout = (run, milliseconds, ...args) =>
    setTimeout(run, milliseconds / 100, ...args);
`;

describe.each(RUNTIMES)(
  "the thread that scans, in %s",
  (_name, { exe, preload }) => {
    test.each([
      ["--json", '"docker-doctor/pin-image-version"'],
      ["--verbose", "FROM alpine:latest"],
    ])(
      "gives its result to %s",
      async (flag, found) => {
        const { code, stderr, stdout } = await run(exe, [
          path.join(DIST, "cli.mjs"),
          flag,
          project,
        ]);

        expect(stderr).toBe("");
        expect(stdout).toContain(found);
        expect(code).toBe(0);
      },
      TEST_TIMEOUT_MS
    );

    test.each([
      ["fails", 'throw new Error("a rule broke");', "Error: a rule broke"],
      [
        "ends without a result",
        "process.exit(0);",
        "Error: The scan stopped before it was done. Run docker-doctor again.",
      ],
    ])(
      "ends the run with one message when it %s",
      async (_case, thread, message) => {
        expect(await scanWithThread(exe, thread, ["--json"])).toEqual({
          code: 1,
          signal: null,
          stderr: `${message}\n`,
          stdout: "",
        });
      },
      TEST_TIMEOUT_MS
    );

    test(
      "ends the run with one message when it never answers",
      async () => {
        const hurry = path.join(temp, "hurry.cjs");
        fs.writeFileSync(hurry, HURRY);

        const ended = await scanWithThread(
          exe,
          "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);",
          ["--json"],
          [preload, hurry]
        );

        expect(ended).toEqual({
          code: 1,
          signal: null,
          stderr:
            "Error: The scan did not start within 30 seconds. Run docker-doctor again.\n",
          stdout: "",
        });
      },
      TEST_TIMEOUT_MS
    );

    test(
      "sets no limit on a scan that has started",
      async () => {
        const hurry = path.join(temp, "hurry.cjs");
        fs.writeFileSync(hurry, HURRY);

        // The limit is over after 300 ms here, and the thread goes on for 1 s.
        const ended = await scanWithThread(
          exe,
          `import { parentPort } from "node:worker_threads";
parentPort.postMessage({ kind: "started" });
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
throw new Error("the scan ran on");`,
          ["--json"],
          [preload, hurry]
        );

        expect(ended).toEqual({
          code: 1,
          signal: null,
          stderr: "Error: the scan ran on\n",
          stdout: "",
        });
      },
      TEST_TIMEOUT_MS
    );
  }
);

test.each([
  [["--verbose"], true],
  [["--verbose", "--json"], false],
  [["--verbose", "--score"], false],
  [[], false],
])(
  "with %p it gives back file contents: %p",
  async (args, quotesFiles) => {
    const { stderr } = await scanWithThread(
      "node",
      `import { workerData } from "node:worker_threads";
throw new Error(\`quotes files: \${workerData.quotesFiles}\`);`,
      args
    );

    expect(stderr).toBe(`Error: quotes files: ${quotesFiles}\n`);
  },
  TEST_TIMEOUT_MS
);

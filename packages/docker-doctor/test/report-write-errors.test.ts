import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Runs the built CLI under Node with stdout sent to a full device, a full
// file and a pipe, because each of them fails in its own way.

const CLI = path.join(import.meta.dir, "..", "dist", "cli.mjs");
const FULL_DEVICE = "/dev/full";
const WRITE_ERROR = /^Error: could not write the output: .+\n$/u;

// Enough findings for a report many times the size of a pipe buffer.
const FINDING_COUNT = 2000;

let dir = "";
let project = "";

beforeAll(() => {
  if (!fs.existsSync(CLI)) {
    throw new Error(
      `Built CLI not found at ${CLI}. Run: bun run build --filter @docker-doctor/cli`
    );
  }

  dir = fs.mkdtempSync(path.join(os.tmpdir(), "dd-write-errors-"));
  project = path.join(dir, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(
    path.join(project, "Dockerfile"),
    `FROM node:latest\n${"ADD https://example.com/a.tgz /opt/\n".repeat(FINDING_COUNT)}`
  );
});

afterAll(() => {
  fs.rmSync(dir, { force: true, recursive: true });
});

// The script reads the CLI as $CLI, the scanned directory as $PROJECT and a
// scratch file as $OUT.
const runShell = async (script: string) => {
  const proc = Bun.spawn(["sh", "-c", script], {
    env: {
      ...process.env,
      CLI,
      OUT: path.join(dir, "report.json"),
      PROJECT: project,
    },
    stderr: "pipe",
    stdout: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { exitCode, stderr, stdout };
};

describe("output that cannot be written", () => {
  test.skipIf(!fs.existsSync(FULL_DEVICE)).each(["--json", "--score", ""])(
    "exits 2 with one message on a full device: %j",
    async (flag) => {
      const { exitCode, stderr } = await runShell(
        `node "$CLI" "$PROJECT" ${flag} > ${FULL_DEVICE}`
      );

      expect(stderr).toMatch(WRITE_ERROR);
      expect(exitCode).toBe(2);
    }
  );

  // The file size limit stands in for a disk that fills up mid-report.
  test.skipIf(process.platform === "win32")(
    "exits 2 when only the start of the report fits",
    async () => {
      const { exitCode, stderr } = await runShell(
        `ulimit -f 8; node "$CLI" "$PROJECT" --json > "$OUT"`
      );

      expect(stderr).toMatch(WRITE_ERROR);
      expect(exitCode).toBe(2);
    }
  );
});

describe.skipIf(process.platform === "win32")("output to a pipe", () => {
  test("a reader that closes early causes no error and keeps the exit code", async () => {
    const { stderr, stdout } = await runShell(
      `{ node "$CLI" "$PROJECT" --json --fail-on warning; echo "exit $?" >&2; } | head -1`
    );

    expect(stdout).toBe("{\n");
    expect(stderr).toBe("exit 1\n");
  });

  test("a slow reader gets the whole report", async () => {
    const { stderr, stdout } = await runShell(
      `node "$CLI" "$PROJECT" --json | { sleep 1; cat; }`
    );

    const report: unknown = JSON.parse(stdout);

    expect(report).toHaveProperty(`diagnostics[${FINDING_COUNT - 1}]`);
    expect(stderr).toBe("");
  });
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CLI = path.join(import.meta.dir, "..", "dist", "cli.mjs");
const RUN_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = 30_000;

// Makes a report several times the size of a pipe.
const FILE_COUNT = 300;

let project = "";

beforeAll(() => {
  project = fs.mkdtempSync(path.join(os.tmpdir(), "dd-slow-reader-"));

  for (let file = 0; file < FILE_COUNT; file += 1) {
    fs.writeFileSync(
      path.join(project, `Dockerfile.${file}`),
      'FROM alpine:latest\nCMD ["sh"]\n'
    );
  }
});

afterAll(() => {
  fs.rmSync(project, { force: true, recursive: true });
});

describe.skipIf(process.platform === "win32")("a slow reader", () => {
  test.each([
    ["Node", "node"],
    ["Bun", process.execPath],
  ])(
    "gets every finding from %s",
    async (_name, exe) => {
      const proc = Bun.spawn(
        [
          "sh",
          "-c",
          `"$0" "$1" --verbose "$2" | while IFS= read -r line; do printf '%s\\n' "$line"; done`,
          exe,
          CLI,
          project,
        ],
        { stderr: "pipe", stdout: "pipe", timeout: RUN_TIMEOUT_MS }
      );

      const stdout = await new Response(proc.stdout).text();
      const printed = stdout.match(/pin-image-version/gu) ?? [];

      expect(printed).toHaveLength(FILE_COUNT);
      expect(stdout).toContain("Report issues and star the repository!");
    },
    TEST_TIMEOUT_MS
  );
});

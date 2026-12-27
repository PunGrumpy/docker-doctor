import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CLI = path.join(import.meta.dir, "..", "dist", "cli.mjs");

// `path.posix.normalize` copies the path for each `..` on Node and does not on Bun,
// so only the built CLI on Node can show it. It then takes a minute for this one.
const LONG_PATH = "../".repeat(80_000);
const LIMIT_MS = 8000;
const TIMEOUT_MS = 90_000;

const FILES = {
  Dockerfile: `FROM alpine:3.21\nCOPY ${LONG_PATH}a /a\nRUN cd ${LONG_PATH} && npm ci\nUSER app\n`,
  "compose.yaml": `services:\n  web:\n    build: ${LONG_PATH}\n    devices: ["${LONG_PATH}:/a"]\n    volumes: ["${LONG_PATH}:/b"]\n`,
};

test(
  "a long path is read in linear time",
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-long-paths-"));

    try {
      for (const [file, text] of Object.entries(FILES)) {
        fs.writeFileSync(path.join(root, file), text);
      }

      const proc = Bun.spawn(["node", CLI, root, "--json"], {
        stderr: "ignore",
        stdout: "pipe",
      });

      const report = await new Response(proc.stdout).text();

      await proc.exited;

      // The clock on the wall also counts the other jobs of the machine.
      const { cpuTime } = proc.resourceUsage() ?? {};

      expect(Number(cpuTime?.total) / 1000).toBeLessThan(LIMIT_MS);
      expect(JSON.parse(report)).toMatchObject({
        analyzedFiles: 2,
        failures: [],
      });
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  },
  TIMEOUT_MS
);

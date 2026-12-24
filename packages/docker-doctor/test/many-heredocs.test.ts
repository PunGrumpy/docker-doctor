import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CLI = path.join(import.meta.dir, "..", "dist", "cli.mjs");

// Node moves every item of a long array when the first is taken off and Bun
// does not, so only the built CLI on Node can show a list that is read that
// way. It then takes 35 seconds for this many heredocs.
const HEREDOCS = 150_000;
const LIMIT_MS = 8000;
const TIMEOUT_MS = 60_000;

const DOCKERFILE = [
  "FROM alpine:3.20",
  `RUN cat${" <<a".repeat(HEREDOCS)}`,
  "a\n".repeat(HEREDOCS),
].join("\n");

test(
  "a RUN with many heredocs is read in linear time",
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-many-heredocs-"));

    try {
      fs.writeFileSync(path.join(root, "Dockerfile"), DOCKERFILE);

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
        analyzedFiles: 1,
        failures: [],
      });
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  },
  TIMEOUT_MS
);

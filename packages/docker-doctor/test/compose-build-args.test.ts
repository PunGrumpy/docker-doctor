import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CLI = path.join(import.meta.dir, "..", "dist", "cli.mjs");
const TIMEOUT_MS = 30_000;

const FILES = {
  "api/Dockerfile": `FROM node:22 AS dev
# docker-doctor-ignore no-root-user
FROM node:22 AS test
FROM node:22
USER node
`,
  "compose.yaml": `services:
  web:
    build:
      context: api
      target: dev
  job:
    build:
      dockerfile_inline: |
        FROM alpine:3.21
        COPY . .
        USER root
`,
  "docker-doctor.config.json": JSON.stringify({
    categories: {
      "Best Practices": "off",
      Compose: "off",
      "Image Size": "off",
    },
  }),
};

const run = async (root: string): Promise<string> => {
  const proc = Bun.spawn(["node", CLI, root, "--json"], {
    stderr: "ignore",
    stdout: "pipe",
  });

  return await new Response(proc.stdout).text();
};

test(
  "the CLI judges a Dockerfile as the services of the Compose file build it",
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-compose-build-"));
    const rule = "docker-doctor/no-root-user";

    try {
      for (const [file, text] of Object.entries(FILES)) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), text);
      }

      expect(JSON.parse(await run(root))).toMatchObject({
        diagnostics: [
          { file: "api/Dockerfile", line: 1, rule },
          { file: "compose.yaml", line: 11, rule },
          {
            file: "compose.yaml",
            line: 9,
            rule: "docker-doctor/use-dockerignore",
          },
        ],
        suppressed: [],
      });

      fs.writeFileSync(
        path.join(root, "compose.yaml"),
        FILES["compose.yaml"].replace("target: dev", "target: test")
      );

      // The ignore comment of the Dockerfile covers this one.
      expect(JSON.parse(await run(root))).toMatchObject({
        suppressed: [{ file: "api/Dockerfile", line: 3, rule }],
      });
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  },
  TIMEOUT_MS
);

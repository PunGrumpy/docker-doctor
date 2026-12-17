import { beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A scan that fails, in a pre-commit hook or CI, has to say which findings
// failed it without a second run under --verbose or --json.

const CLI = path.join(import.meta.dir, "..", "dist", "cli.mjs");
const fixture = (name: string) => path.join(import.meta.dir, "fixtures", name);

// CI disables the score animation; NO_COLOR and FORCE_COLOR=0 turn off chalk.
const PLAIN_ENV = { CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" };

const SECRET_COUNT = 12;
const LISTED_LIMIT = 10;

const runPlain = async (args: string[]) => {
  const proc = Bun.spawn(["node", CLI, ...args], {
    env: { ...process.env, ...PLAIN_ENV },
    stderr: "pipe",
    stdout: "pipe",
  });

  const stdout = await new Response(proc.stdout).text();
  const exitCode = await proc.exited;

  return { exitCode, stdout };
};

// The lines under the heading, up to the blank line that ends the block.
const failingBlock = (stdout: string): string[] => {
  const lines = stdout.split("\n");
  const heading = lines.findIndex((line) => line.endsWith("failed the scan:"));

  if (heading === -1) {
    return [];
  }

  return lines
    .slice(heading, lines.indexOf("", heading))
    .map((line) => line.trim());
};

const withDockerfile = async (
  dockerfile: string,
  check: (root: string) => Promise<void>
): Promise<void> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-failing-"));

  try {
    fs.writeFileSync(path.join(root, ".dockerignore"), "node_modules\n");
    fs.writeFileSync(path.join(root, "Dockerfile"), dockerfile);
    await check(root);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
};

// Warnings: no-root-user and avoid-dev-dependencies. Infos:
// require-healthcheck and require-labels. No errors.
const WARNINGS_DOCKERFILE = [
  "FROM node:22.2.0-alpine",
  "WORKDIR /app",
  "COPY package.json ./",
  "RUN npm ci",
  "COPY . .",
  'CMD ["node", "index.js"]',
].join("\n");

// Saves a report of WARNINGS_DOCKERFILE, then adds one warning,
// absolute-workdir on line 6.
const withNewFinding = async (
  check: (root: string, baseline: string) => Promise<void>
): Promise<void> => {
  await withDockerfile(WARNINGS_DOCKERFILE, async (root) => {
    const baseline = path.join(root, "baseline.json");
    const saved = await runPlain([root, "--json"]);

    fs.writeFileSync(baseline, saved.stdout);
    fs.writeFileSync(
      path.join(root, "Dockerfile"),
      WARNINGS_DOCKERFILE.replace("COPY . .", "COPY . .\nWORKDIR app")
    );
    await check(root, baseline);
  });
};

// The header line of each finding in --verbose output.
const findingHeaders = (stdout: string): string[] =>
  stdout
    .split("\n")
    .filter((line) => line.includes(" [docker-doctor/"))
    .map((line) => line.trim());

beforeAll(async () => {
  const exists = await Bun.file(CLI).exists();

  if (!exists) {
    throw new Error(
      `Built CLI not found at ${CLI}. Run: bun run build --filter @docker-doctor/cli`
    );
  }
});

describe("a failing scan names the findings that failed it", () => {
  test("an error finding is listed with its file, line and rule", async () => {
    const { exitCode, stdout } = await runPlain([fixture("with-error")]);

    expect(exitCode).toBe(1);
    expect(failingBlock(stdout)).toEqual([
      "1 finding failed the scan:",
      "Dockerfile:2  error  docker-doctor/no-secrets-in-env",
    ]);
    expect(stdout.indexOf("failed the scan:")).toBeLessThan(
      stdout.indexOf("Run docker-doctor --verbose")
    );
  });

  test("lists at most 10 findings and counts the rest", async () => {
    const dockerfile = [
      "FROM node:22.2.0-alpine",
      ...Array.from(
        { length: SECRET_COUNT },
        (_, index) => `ENV API_TOKEN_${index + 1}=value${index + 1}`
      ),
      "USER node",
    ].join("\n");

    await withDockerfile(dockerfile, async (root) => {
      const { stdout } = await runPlain([root]);
      const block = failingBlock(stdout);

      expect(block[0]).toBe(`${SECRET_COUNT} findings failed the scan:`);
      expect(block.slice(1, -1)).toHaveLength(LISTED_LIMIT);
      expect(block[1]).toBe(
        "Dockerfile:2  error  docker-doctor/no-secrets-in-env"
      );
      expect(block.at(-1)).toBe(`and ${SECRET_COUNT - LISTED_LIMIT} more`);
    });
  });

  test("--fail-on warning lists the warnings and leaves out the infos", async () => {
    await withDockerfile(WARNINGS_DOCKERFILE, async (root) => {
      const byDefault = await runPlain([root]);
      const onWarning = await runPlain([root, "--fail-on", "warning"]);
      const block = failingBlock(onWarning.stdout);

      expect(byDefault.exitCode).toBe(0);
      expect(failingBlock(byDefault.stdout)).toEqual([]);
      expect(onWarning.exitCode).toBe(1);
      expect(block[0]).toBe("2 findings failed the scan:");
      expect(block.slice(1).every((line) => line.includes("  warning  "))).toBe(
        true
      );
    });
  });

  test("--fail-on none prints no list", async () => {
    const { exitCode, stdout } = await runPlain([
      fixture("with-error"),
      "--fail-on",
      "none",
    ]);

    expect(exitCode).toBe(0);
    expect(stdout).not.toContain("failed the scan");
  });

  test("with --baseline only the new finding is listed", async () => {
    await withNewFinding(async (root, baseline) => {
      const { exitCode, stdout } = await runPlain([
        root,
        "--fail-on",
        "warning",
        "--baseline",
        baseline,
      ]);

      expect(exitCode).toBe(1);
      expect(failingBlock(stdout)).toEqual([
        "1 finding failed the scan:",
        "Dockerfile:6  warning  docker-doctor/absolute-workdir",
      ]);
    });
  });

  test("--verbose with --baseline marks only the new finding new", async () => {
    await withNewFinding(async (root, baseline) => {
      const compared = await runPlain([
        root,
        "--verbose",
        "--baseline",
        baseline,
      ]);

      const plain = await runPlain([root, "--verbose"]);
      const headers = findingHeaders(compared.stdout);

      expect(headers.filter((line) => line.endsWith(" new"))).toEqual([
        "⚠ WARN [docker-doctor/absolute-workdir]:6 new",
      ]);
      expect(headers.length).toBeGreaterThan(1);
      expect(
        findingHeaders(plain.stdout).some((line) => line.endsWith(" new"))
      ).toBe(false);
    });
  });
});

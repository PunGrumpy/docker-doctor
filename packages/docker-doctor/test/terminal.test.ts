import { beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Characterization tests for the human-readable report. They assert stable
// substrings, not whole output, so restyling does not break them.

const CLI = path.join(import.meta.dir, "..", "dist", "cli.mjs");
const fixture = (name: string) => path.join(import.meta.dir, "fixtures", name);

const TAINTED_REASON_TAIL = 1000;

// The rule name, the location and a reason capped at 300 characters.
const TERMINAL_LINE_BUDGET = 400;

// CI disables the score animation; NO_COLOR and FORCE_COLOR=0 turn off chalk.
const PLAIN_ENV = { CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" };

const runPlain = async (args: string[]) => {
  const proc = Bun.spawn(["node", CLI, ...args], {
    env: { ...process.env, ...PLAIN_ENV },
    stderr: "pipe",
    stdout: "pipe",
  });

  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const exitCode = await proc.exited;

  return { exitCode, stderr, stdout };
};

beforeAll(async () => {
  const exists = await Bun.file(CLI).exists();

  if (!exists) {
    throw new Error(
      `Built CLI not found at ${CLI}. Run: bun run build --filter @docker-doctor/cli`
    );
  }
});

describe("terminal report", () => {
  test("migration notice counts distinct files", async () => {
    const { stdout } = await runPlain([fixture("low-score-no-errors")]);
    expect(stdout).toMatch(/require-resource-limits ×\d+ across 1 file\b/u);
    expect(stdout).not.toContain("across 15 files");
  });

  test("migration notice starts at five findings of one rule", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-migration-"));

    const scanServices = async (count: number): Promise<string> => {
      const services = Array.from(
        { length: count },
        (_, i) => `  svc${i}:\n    image: nginx:1.27.0\n`
      );

      fs.writeFileSync(
        path.join(root, "compose.yaml"),
        `services:\n${services.join("")}`
      );

      const { stdout } = await runPlain([root]);

      return stdout;
    };

    try {
      expect(await scanServices(4)).not.toContain("Migration-scale change");
      expect(await scanServices(5)).toContain(
        "require-resource-limits ×5 across 1 file\n"
      );
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  test("default output lists category counts and the verbose hint", async () => {
    const { stdout } = await runPlain([fixture("with-error")]);
    expect(stdout).toContain("Security ›");
    expect(stdout).toContain("Run docker-doctor --verbose");
    expect(stdout).toContain("/ 100");
  });

  test("the summary counts one finding as 1 issue and several as All N issues", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-one-issue-"));

    try {
      fs.writeFileSync(
        path.join(root, "Dockerfile"),
        [
          "FROM node:22.2.0-alpine",
          'LABEL org.opencontainers.image.source="x"',
          "ENV DB_PASSWORD=hunter2",
          "USER node",
          'HEALTHCHECK CMD node -e "1"',
          'CMD ["node", "index.js"]',
          "",
        ].join("\n")
      );

      const one = await runPlain([root]);
      const several = await runPlain([fixture("with-error")]);

      expect(one.stdout).toContain("\n  1 issue\n");
      expect(one.stdout).not.toContain("All 1 issues");
      expect(several.stdout).toContain("\n  All 3 issues\n");
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  test("verbose output shows severity prefixes, code frames and help", async () => {
    const { stdout } = await runPlain([fixture("with-error"), "--verbose"]);
    expect(stdout).toContain("ERROR");
    expect(stdout).toContain("│");
    expect(stdout).toContain("Help:");
  });

  test("an empty project gets a notice instead of a healthy score", async () => {
    const { exitCode, stdout } = await runPlain([fixture("empty")]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("No Dockerfiles or Compose files found");
    expect(stdout).not.toContain("looks healthy");
    expect(stdout).not.toContain("/ 100");
    expect(stdout).not.toContain("Share:");
  });

  test("an incomplete scan claims no healthy project and offers no share link", async () => {
    const { exitCode, stdout } = await runPlain([fixture("partly-broken")]);
    expect(exitCode).toBe(2);
    expect(stdout).toContain("Incomplete scan: 1 file could not be analyzed");
    expect(stdout).not.toContain("looks healthy");
    expect(stdout).not.toContain("Share:");
  });

  test("a scan that analyzed no file prints no score", async () => {
    const { exitCode, stderr, stdout } = await runPlain([
      fixture("unterminated-heredoc"),
    ]);

    expect(exitCode).toBe(2);
    expect(stderr).toContain("could not analyze 1 file.\n");
    expect(stdout).toContain("could not be read or parsed are listed above");
    expect(stdout).toContain(
      "Docker Doctor checked none of the 1 discovered file, so there is no score."
    );
    expect(stdout).not.toContain("/ 100");
    expect(stdout).not.toContain("looks healthy");
    expect(stdout).not.toContain("Share:");
  });

  test("a file with nothing to check is not said to have failed", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-nothing-"));

    try {
      fs.writeFileSync(path.join(root, "Dockerfile"), "# later\n");

      const { exitCode, stdout } = await runPlain([root]);

      expect(exitCode).toBe(0);
      expect(stdout).toContain("there is no score");
      expect(stdout).not.toContain("listed above");
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  test("a complete scan still offers the share link", async () => {
    const { exitCode, stdout } = await runPlain([fixture("clean")]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("Share:");
    expect(stdout).not.toContain("Incomplete scan");
  });

  test("no ANSI escape sequences when colors are disabled", async () => {
    const [plain, verbose] = await Promise.all([
      runPlain([fixture("with-error")]),
      runPlain([fixture("with-error"), "--verbose"]),
    ]);

    expect(plain.stdout).not.toContain("\u001B");
    expect(verbose.stdout).not.toContain("\u001B");
  });

  test("a suppressed finding is counted in one line, and listed with its reason under --verbose", async () => {
    const plain = await runPlain([fixture("ignore-dockerfile")]);

    expect(plain.stdout).toContain("3 findings suppressed by ignore comments");
    expect(plain.stdout).not.toContain("local-only placeholder");

    const verbose = await runPlain([fixture("ignore-dockerfile"), "--verbose"]);

    expect(verbose.stdout).toContain(
      "3 findings suppressed by ignore comments"
    );
    expect(verbose.stdout).toMatch(
      /docker-doctor\/no-secrets-in-env {2}Dockerfile:6 {2}local-only placeholder, never deployed/u
    );
    expect(verbose.stdout).toMatch(
      /docker-doctor\/require-labels {2}Dockerfile:3 {2}labels come from the build pipeline/u
    );
  });

  test("a suppressed reason is flattened and capped before it reaches the terminal", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-reason-"));

    try {
      fs.writeFileSync(
        path.join(root, "Dockerfile"),
        [
          "FROM node:22.11.0-slim",
          `# docker-doctor-ignore no-root-user -- see\u001B[31m red\r\u{E0041}${"x".repeat(TAINTED_REASON_TAIL)}`,
          "USER root",
          "",
        ].join("\n")
      );

      const { stdout } = await runPlain([root, "--verbose"]);

      const listed = stdout
        .split("\n")
        .find((line) => line.includes("docker-doctor/no-root-user"));

      expect(listed).toContain("Dockerfile:3");
      expect(listed).toContain("see [31m red");
      expect(listed).not.toContain("\u001B");
      expect(listed).not.toContain("\r");
      expect(listed).not.toContain("\u{E0041}");
      expect(listed?.length).toBeLessThan(TERMINAL_LINE_BUDGET);
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  test("a scan with nothing suppressed prints no suppressed line", async () => {
    const { stdout } = await runPlain([fixture("with-error")]);

    expect(stdout).not.toContain("suppressed");
  });
});

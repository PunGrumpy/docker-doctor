import { beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A scanned repository controls its file names and file content. None of
// that text may reach the terminal as a control sequence, whichever stream
// it is printed on.

const CLI = path.join(import.meta.dir, "..", "dist", "cli.mjs");

// CI disables the score animation; NO_COLOR and FORCE_COLOR=0 turn off chalk,
// so any ESC left in the output came from the scanned files.
const PLAIN_ENV = { CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" };

const SCAN_FAILURE_EXIT_CODE = 2;

// ESC and the C1 CSI start escape sequences, BEL ends an OSC sequence and
// a carriage return lets later text overwrite a line already printed.
const CONTROL_CHARACTERS = [
  { char: "\u001B", name: "ESC" },
  { char: "\u009B", name: "C1 CSI" },
  { char: "\u0007", name: "BEL" },
  { char: "\r", name: "carriage return" },
];

const expectNoControlCharacters = (output: string): void => {
  for (const { char, name } of CONTROL_CHARACTERS) {
    expect(output.includes(char), `output contains ${name}`).toBe(false);
  }
};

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

const withProject = async (
  files: Record<string, string>,
  check: (root: string) => Promise<void>
): Promise<void> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-control-"));

  try {
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(root, name), content);
    }

    await check(root);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
};

const TAINTED_DOCKERFILE_NAME = "Dockerfile.\u001B[31mred";

// Some file systems refuse control characters in a name. The case that
// needs one is skipped there rather than failing on setup.
const fileSystemAcceptsControlCharacters = (): boolean => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-control-probe-"));

  try {
    fs.writeFileSync(path.join(root, TAINTED_DOCKERFILE_NAME), "");

    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
};

beforeAll(async () => {
  const exists = await Bun.file(CLI).exists();

  if (!exists) {
    throw new Error(
      `Built CLI not found at ${CLI}. Run: bun run build --filter @docker-doctor/cli`
    );
  }
});

describe("scanned text printed to the terminal", () => {
  test("a rule message and code frame quoting an escape sequence print clean", async () => {
    await withProject(
      {
        Dockerfile: [
          "FROM node:22.11.0-slim",
          "ADD ./\u001B[2Jfiles /app",
          "",
        ].join("\n"),
      },
      async (root) => {
        const { stderr, stdout } = await runPlain([root, "--verbose"]);

        expectNoControlCharacters(stdout);
        expectNoControlCharacters(stderr);

        expect(stdout).toContain("docker-doctor/prefer-copy-over-add");
        expect(stdout).toContain("files /app");
      }
    );
  });

  test.skipIf(!fileSystemAcceptsControlCharacters())(
    "a file name carrying an escape sequence prints clean",
    async () => {
      await withProject(
        {
          [TAINTED_DOCKERFILE_NAME]: [
            "FROM node:22.11.0-slim",
            "ADD ./files /app",
            "# docker-doctor-ignore no-root-user -- the build needs root",
            "USER root",
            "",
          ].join("\n"),
        },
        async (root) => {
          const { stderr, stdout } = await runPlain([root, "--verbose"]);

          expectNoControlCharacters(stdout);
          expectNoControlCharacters(stderr);

          expect(stdout).toContain("Dockerfile(s): Dockerfile. [31mred");
          expect(stdout).toContain("\nDockerfile. [31mred\n");
          expect(stdout).toContain("docker-doctor/prefer-copy-over-add");
          expect(stdout).toMatch(
            /docker-doctor\/no-root-user {2}Dockerfile\. \[31mred:4/u
          );
        }
      );
    }
  );

  test.skipIf(!fileSystemAcceptsControlCharacters())(
    "a failing finding in a file name carrying an escape sequence prints clean",
    async () => {
      await withProject(
        {
          [TAINTED_DOCKERFILE_NAME]: [
            "FROM node:22.11.0-slim",
            "ENV DB_PASSWORD=hunter2",
            "USER node",
            "",
          ].join("\n"),
        },
        async (root) => {
          const { exitCode, stderr, stdout } = await runPlain([root]);

          expectNoControlCharacters(stdout);
          expectNoControlCharacters(stderr);

          expect(exitCode).toBe(1);
          expect(stdout).toContain(
            "\n    Dockerfile. [31mred:2  error  docker-doctor/no-secrets-in-env\n"
          );
        }
      );
    }
  );

  test("a parser error on a line with an escape sequence prints clean", async () => {
    await withProject(
      {
        Dockerfile: [
          "FROM alpine:3.20",
          "RUN <<E\u001B[2JOF",
          "echo hi",
          "",
        ].join("\n"),
      },
      async (root) => {
        const { exitCode, stderr, stdout } = await runPlain([root]);

        expectNoControlCharacters(stderr);
        expectNoControlCharacters(stdout);

        expect(exitCode).toBe(SCAN_FAILURE_EXIT_CODE);
        expect(stderr).toContain(
          "Failed to analyze Dockerfile Dockerfile: Unterminated heredoc: the one opened on line 2"
        );
        expect(stderr).toContain(
          "  - Dockerfile: Unterminated heredoc: the one opened on line 2"
        );
      }
    );
  });

  test("a Compose error quoting an escape sequence prints clean", async () => {
    await withProject(
      {
        // ESC c resets the whole terminal, and yaml's own error quotes the
        // alias name that carries it.
        "compose.yaml": [
          "services:",
          "  web:",
          "    image: *web\u001Bc\u0007",
          "",
        ].join("\n"),
      },
      async (root) => {
        const { exitCode, stderr, stdout } = await runPlain([root]);

        expectNoControlCharacters(stderr);
        expectNoControlCharacters(stdout);

        expect(exitCode).toBe(SCAN_FAILURE_EXIT_CODE);
        expect(stderr).toContain("Failed to analyze Compose file compose.yaml");
        expect(stderr).toContain("Unresolved alias");
        expect(stderr).toContain("at line 3, column 12");
      }
    );
  });

  test("an unknown rule name in the scanned config prints its warning clean", async () => {
    await withProject(
      {
        Dockerfile: "FROM node:22.11.0-slim\nUSER node\n",
        "docker-doctor.config.json": JSON.stringify({
          rules: { "no\u001B[2Jsuch-rule": "off" },
        }),
      },
      async (root) => {
        const { stderr, stdout } = await runPlain([root]);

        expectNoControlCharacters(stderr);
        expectNoControlCharacters(stdout);

        expect(stderr).toContain("no [2Jsuch-rule");
      }
    );
  });

  test("a config file that fails to parse prints its error clean", async () => {
    await withProject(
      {
        Dockerfile: "FROM node:22.11.0-slim\nUSER node\n",
        "docker-doctor.config.json": '{"rules": \u001B[2J}',
      },
      async (root) => {
        const { exitCode, stderr, stdout } = await runPlain([root]);

        expectNoControlCharacters(stderr);
        expectNoControlCharacters(stdout);

        expect(exitCode).not.toBe(0);
        expect(stderr).toContain("Error: ");
        expect(stderr).toContain("docker-doctor.config.json");
      }
    );
  });

  test.skipIf(!fileSystemAcceptsControlCharacters())(
    "a Compose pairing warning naming a tainted directory prints clean",
    async () => {
      await withProject({}, async (root) => {
        const directory = path.join(root, "app\u001B[2J");
        const compose = "services:\n  web:\n    image: nginx:1.27.3\n";

        fs.mkdirSync(directory);

        for (const name of [
          "compose.yaml",
          "compose.yml",
          "compose.override.yaml",
        ]) {
          fs.writeFileSync(path.join(directory, name), compose);
        }

        const { stderr, stdout } = await runPlain([root]);

        expectNoControlCharacters(stderr);
        expectNoControlCharacters(stdout);

        expect(stderr).toContain("Found several Compose base files");
      });
    }
  );

  test("ordinary text keeps its content", async () => {
    await withProject(
      {
        Dockerfile: [
          "FROM node:22.11.0-slim",
          "ADD ./files /app",
          "RUN apt-get update && \\",
          "\tapt-get install -y --no-install-recommends curl",
          "",
        ].join("\n"),
      },
      async (root) => {
        const { stderr, stdout } = await runPlain([root, "--verbose"]);

        expectNoControlCharacters(stdout);
        expectNoControlCharacters(stderr);

        expect(stdout).toContain("Dockerfile(s): Dockerfile\n");
        expect(stdout).toContain("\nDockerfile\n");
        expect(stdout).toContain(
          "\tapt-get install -y --no-install-recommends curl"
        );
        expect(stdout).toContain(
          "ADD instruction used for regular files: './files /app'"
        );
      }
    );
  });
});

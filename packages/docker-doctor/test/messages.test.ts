import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createRandom } from "../../core/test/random";

// Runs the built CLI with its output in pipes, on values nobody means to pass
// and on names somebody chose with care.

const CLI = path.join(import.meta.dir, "..", "dist", "cli.mjs");
const FIXTURE = path.join(import.meta.dir, "fixtures", "with-error");
const RUN_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = 60_000;

let temp = "";

beforeAll(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-messages-"));
});

afterAll(() => {
  fs.rmSync(temp, { force: true, recursive: true });
});

const run = async (command: string[], cwd = temp) => {
  const proc = Bun.spawn(command, {
    cwd,
    env: { ...process.env, CI: "1" },
    stderr: "pipe",
    stdout: "pipe",
    timeout: RUN_TIMEOUT_MS,
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { exitCode, stderr, stdout };
};

const runCli = async (args: string[]) => await run(["node", CLI, ...args]);

const makeProject = (name: string, files: Record<string, string>): string => {
  const project = path.join(temp, name);
  fs.mkdirSync(project, { recursive: true });

  for (const [file, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(project, file), content);
  }

  return project;
};

describe("values nobody means to pass", () => {
  test.each([
    ["the directory", [""]],
    ["--config", [FIXTURE, "--config", ""]],
    ["--config=", [FIXTURE, "--config="]],
    ["--baseline", [FIXTURE, "--baseline", ""]],
    ["--agent", ["install", "--agent", ""]],
    ["a second --agent", ["install", "--agent", "claude-code", ""]],
    ["a rule", ["rules", "explain", ""]],
  ])(
    "an empty value for %s is refused and nothing else happens",
    async (_name, args) => {
      const { exitCode, stderr, stdout } = await runCli(args);

      expect(stderr).toContain("The value is empty.");
      expect(stdout).toBe("");
      expect(exitCode).toBe(1);
    },
    TEST_TIMEOUT_MS
  );

  test.each([
    ["no-rot-user", "Did you mean no-root-user?"],
    ["docker-doctor/no-rot-user", "Did you mean docker-doctor/no-root-user?"],
    ["zzz", "Run docker-doctor rules list"],
  ])(
    "rules explain %s says what to do next",
    async (rule, hint) => {
      const { exitCode, stderr } = await runCli(["rules", "explain", rule]);

      expect(stderr).toContain(hint);
      expect(exitCode).toBe(1);
    },
    TEST_TIMEOUT_MS
  );

  test(
    "a mistyped agent id gets a suggestion",
    async () => {
      const { stderr } = await runCli(["install", "--agent", "claude-cod"]);

      expect(stderr).toContain("Did you mean claude-code?");
    },
    TEST_TIMEOUT_MS
  );

  test.skipIf(process.platform === "win32").each([
    ["a scan", '"$0" "$1"'],
    ["install", '"$0" "$1" install --agent claude-code'],
    ["a scan word", '"$0" "$1" scan x'],
  ])(
    "%s in a directory that was deleted ends with one message",
    async (_name, command) => {
      const gone = fs.mkdtempSync(path.join(temp, "gone-"));

      const { exitCode, stderr } = await run(
        ["sh", "-c", `rmdir "$PWD" && ${command}`, "node", CLI],
        gone
      );

      expect(stderr).not.toContain("    at ");
      expect(stderr).toMatch(
        /^Error: the current directory no longer exists\.|^Error: Unknown command/u
      );
      expect(exitCode).toBe(1);
    },
    TEST_TIMEOUT_MS
  );

  test.skipIf(process.platform === "win32").each([
    ["a scan of another directory", [FIXTURE, "--json", "--fail-on", "none"]],
    ["rules list", ["rules", "list"]],
    ["rules explain", ["rules", "explain", "no-root-user"]],
  ])(
    "%s works in a directory that was deleted",
    async (_name, args) => {
      const gone = fs.mkdtempSync(path.join(temp, "gone-"));

      const { exitCode, stderr, stdout } = await run(
        ["sh", "-c", 'rmdir "$PWD" && "$0" "$@"', "node", CLI, ...args],
        gone
      );

      expect(stderr).toBe("");
      expect(stdout).not.toBe("");
      expect(exitCode).toBe(0);
    },
    TEST_TIMEOUT_MS
  );
});

describe("a baseline saved by another shell", () => {
  test.each([
    [
      "UTF-16 with a mark",
      (text: string) => Buffer.from(`\uFEFF${text}`, "utf-16le"),
    ],
    ["UTF-8 with a mark", (text: string) => Buffer.from(`\uFEFF${text}`)],
  ])(
    "is read as %s",
    async (name, encode) => {
      const saved = await runCli([FIXTURE, "--json", "--fail-on", "none"]);
      const file = path.join(temp, `${name}.json`);
      fs.writeFileSync(file, encode(saved.stdout));

      const { exitCode, stderr } = await runCli([FIXTURE, "--baseline", file]);

      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
    },
    TEST_TIMEOUT_MS
  );

  test(
    "that does not exist comes with the command that saves one",
    async () => {
      const { stderr } = await runCli([FIXTURE, "--baseline", "nope.json"]);

      expect(stderr).toContain("--json --fail-on none > 'nope.json'");
    },
    TEST_TIMEOUT_MS
  );

  test(
    "with dollar signs in its name is named as written",
    async () => {
      const name = "no$$pe$&.json";

      const { stderr } = await runCli([FIXTURE, "--baseline", name]);

      expect(stderr).toContain(`> '${name}'`);
    },
    TEST_TIMEOUT_MS
  );
});

test(
  "a Compose file with nothing to check is told so, with no list of keys",
  async () => {
    const project = makeProject("networks", {
      "compose.yaml": "networks:\n  a: {}\n",
    });

    const { stdout } = await runCli([project]);

    expect(stdout).toContain(
      "A Compose file needs something the rules check, such as a service."
    );
  },
  TEST_TIMEOUT_MS
);

const SEEDS = 9;
const FORGED = "::error::forged";

const NASTY = [
  "\u001B[2J",
  "\u001B]0;title\u0007",
  "\u009B31m",
  "\r",
  `\n${FORGED}`,
  "\u202E",
  "\u200B",
  "\u2028",
  "name",
  "é",
  " ",
];

// Control characters other than the line break and the tab.
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

const hasControl = (text: string): boolean =>
  CONTROL.test(text.replaceAll(/[\n\t]/gu, ""));

const isForged = (text: string): boolean =>
  text.split("\n").some((line) => line.startsWith(FORGED));

const ESCAPED_NAME = "a\u001B[2J\u009B31m";

describe.skipIf(process.platform === "win32")("names chosen with care", () => {
  test.each([
    ["an empty directory", [ESCAPED_NAME]],
    ["a missing directory", [`${ESCAPED_NAME}/missing`]],
    ["a file", [`${ESCAPED_NAME}.txt`]],
    ["an unknown option", [`--${ESCAPED_NAME}`]],
    ["an unknown rule", ["rules", "explain", ESCAPED_NAME]],
    ["an unknown agent", ["install", "--agent", ESCAPED_NAME]],
  ])(
    "%s with an escape code in its name prints none",
    async (_name, args) => {
      makeProject(ESCAPED_NAME, {});
      fs.writeFileSync(path.join(temp, `${ESCAPED_NAME}.txt`), "");

      const { stderr, stdout } = await runCli(args);

      expect(stdout + stderr).toContain("[2J");
      expect(hasControl(stdout + stderr)).toBe(false);
    },
    TEST_TIMEOUT_MS
  );

  const FORGED_NAME = `a\n${FORGED}`;
  const BASE = "services:\n  web:\n    image: nginx:1.27\n";

  test.each([
    ["the folder of a config with a wrong severity", [FORGED_NAME]],
    ["the word after scan", ["scan", FORGED_NAME]],
    ["an option", [`--${FORGED_NAME}`]],
    ["a missing config", [FIXTURE, "--config", FORGED_NAME]],
    ["a missing baseline", [FIXTURE, "--baseline", FORGED_NAME]],
    ["a config beside the scanned files", ["found", "--config", FORGED_NAME]],
    ["a folder with two base files", ["two"]],
  ])(
    "a line break in %s starts no line of its own",
    async (_name, args) => {
      makeProject(FORGED_NAME, {
        "docker-doctor.config.json": '{"rules":{"no-root-user":"bogus"}}',
      });
      makeProject("found", { [FORGED_NAME]: "" });
      makeProject(path.join("two", FORGED_NAME), {
        "compose.override.yaml": BASE,
        "compose.yaml": BASE,
        "compose.yml": BASE,
      });

      const { stderr } = await runCli(args);

      expect(stderr).toContain(`a ${FORGED}`);
      expect(stderr).not.toContain(`a\n`);
    },
    TEST_TIMEOUT_MS
  );

  test(
    "a line that a parser error quotes is marked as quoted",
    async () => {
      const project = makeProject("broken", {
        "docker-doctor.config.yaml": `rules:\n${FORGED}: a: b\n`,
      });

      const { stderr } = await runCli([project]);

      expect(stderr).toContain(`\n  | ${FORGED}: a: b\n`);
      expect(isForged(stderr)).toBe(false);
    },
    TEST_TIMEOUT_MS
  );

  test(
    `${SEEDS} seeds put no control character, forged line or secret in the output`,
    async () => {
      const wrong: string[] = [];

      const runSeed = async (seed: number): Promise<void> => {
        const random = createRandom(seed);

        const word = (): string =>
          Array.from(
            { length: 1 + Math.floor(random() * 4) },
            () => NASTY[Math.floor(random() * NASTY.length)]
          ).join("");

        const secret = `FAKE${seed}pw`;
        const image = JSON.stringify(word());

        const project = makeProject(`${seed}${word()}`, {
          [`Dockerfile.${word()}`]: `FROM node:latest\nENV DB_PASSWORD=${secret}\n# ${word().replaceAll("\n", " ")}\nRUN curl -u app:${secret} https://example.com\n`,
          "compose.yaml": `services:\n  ${JSON.stringify(word())}:\n    image: ${image}\n    environment:\n      DB_PASSWORD: ${secret}\n    ${JSON.stringify(word())}: 1\n`,
          "docker-doctor.config.json": JSON.stringify({
            [word()]: 1,
            categories: { [word()]: "off" },
            rules: { [word()]: "off" },
          }),
        });

        const refused = path.join(project, "refused.json");

        fs.writeFileSync(
          refused,
          JSON.stringify({ rules: { "no-root-user": word() } })
        );

        const runs = [
          ["--verbose"],
          ["--json"],
          ["--no-config"],
          ["--config", refused],
        ];

        await Promise.all(
          runs.map(async (flags) => {
            const [flag] = flags;
            const { stderr, stdout } = await runCli([project, ...flags]);
            const printed = flag === "--json" ? stderr : stdout + stderr;

            if (hasControl(printed)) {
              wrong.push(`${seed} ${flag} prints a control character`);
            }

            if (isForged(printed)) {
              wrong.push(`${seed} ${flag} prints a forged line`);
            }

            if ((stdout + stderr).includes(secret)) {
              wrong.push(`${seed} ${flag} prints the secret`);
            }
          })
        );
      };

      // A few at once, so the burst stays below the core count.
      const runFrom = async (seed: number): Promise<void> => {
        if (seed <= SEEDS) {
          await runSeed(seed);
          await runFrom(seed + 3);
        }
      };

      await Promise.all([runFrom(1), runFrom(2), runFrom(3)]);

      expect(wrong).toEqual([]);
    },
    TEST_TIMEOUT_MS
  );
});

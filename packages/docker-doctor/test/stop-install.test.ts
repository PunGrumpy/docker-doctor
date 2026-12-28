import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Runs the built CLI in a home of its own, with a file loaded before it that
// raises a signal at a known moment.

const CLI = path.join(import.meta.dir, "..", "dist", "cli.mjs");
const TIMEOUT_MS = 30_000;

const OLD = "the old skill";

const FOLDERS = {
  "claude-code": ".claude",
  // These two share one folder.
  codex: ".agents",
  continue: ".continue",
  cursor: ".agents",
  junie: ".junie",
} as const;

type Agent = keyof typeof FOLDERS;

const AGENTS: readonly Agent[] = ["claude-code", "continue", "junie"];

let temp = "";
let home = "";

const skillFolder = (agent: Agent): string =>
  path.join(home, FOLDERS[agent], "skills", "docker-doctor");

const skillOf = (agent: Agent): "new" | "old" =>
  fs.readFileSync(path.join(skillFolder(agent), "SKILL.md"), "utf-8") === OLD
    ? "old"
    : "new";

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-stop-install-"));
  home = path.join(temp, "home");

  for (const agent of [...AGENTS, "codex"] as const) {
    fs.mkdirSync(skillFolder(agent), { recursive: true });
    fs.writeFileSync(path.join(skillFolder(agent), "SKILL.md"), OLD);
  }
});

afterEach(() => {
  fs.rmSync(temp, { force: true, recursive: true });
});

// A version manager can put a program of its own in the place of node, and
// that one does not work in another home.
const findNode = async (): Promise<string> => {
  const found = await Bun.$`node -p process.execPath`.text();

  return found.trim();
};

const install = async (before: string, agents: readonly Agent[] = AGENTS) => {
  const preload = path.join(temp, "preload.mjs");
  fs.writeFileSync(preload, before);
  const node = await findNode();

  const proc = Bun.spawn(
    [
      node,
      "--import",
      preload,
      CLI,
      "install",
      "--global",
      "--agent",
      ...agents,
    ],
    {
      cwd: temp,
      // Nothing else, so that no variable leads to the folders of a real agent.
      env: { HOME: home, NO_COLOR: "1", PATH: temp, TMPDIR: temp },
      stderr: "pipe",
      stdout: "pipe",
    }
  );

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { code: proc.exitCode, signal: proc.signalCode, stderr, stdout };
};

const signalWhileWriting = (agent: Agent, signal: string): string => `
  import fs from "node:fs";
  const { renameSync } = fs;

  fs.renameSync = (from, to) => {
    renameSync(from, to);

    if (from === ${JSON.stringify(skillFolder(agent))}) {
      process.kill(process.pid, ${JSON.stringify(signal)});
    }
  };
`;

const NOT_INSTALLED = "not installed, because the command was stopped first";

describe.skipIf(process.platform === "win32")("an install that is cut", () => {
  test.each([
    ["SIGHUP", { code: 129, signal: null }],
    ["SIGINT", { code: 130, signal: null }],
    ["SIGQUIT", { code: null, signal: "SIGQUIT" }],
    ["SIGTERM", { code: 143, signal: null }],
  ] as const)(
    "%s says for each agent whether it has the new skill",
    async (signal, end) => {
      const { stderr, stdout, ...ended } = await install(
        signalWhileWriting("continue", signal)
      );

      expect(AGENTS.map(skillOf)).toEqual(["new", "new", "old"]);
      expect(stdout).toContain(`Claude Code → ${skillFolder("claude-code")}`);
      expect(stdout).toContain(`Continue → ${skillFolder("continue")}`);
      expect(stdout).not.toContain("Junie");
      expect(stderr).toBe(`  ⚠ Junie: ${NOT_INSTALLED}\n`);
      expect(ended).toEqual(end);
    },
    TIMEOUT_MS
  );

  test(
    "a signal during the last install still names every agent",
    async () => {
      const { code, stderr, stdout } = await install(
        signalWhileWriting("junie", "SIGINT")
      );

      expect(AGENTS.map(skillOf)).toEqual(["new", "new", "new"]);
      expect(stdout.match(/→/gu)).toHaveLength(AGENTS.length);
      expect(stderr).toBe("");
      expect(code).toBe(130);
    },
    TIMEOUT_MS
  );

  test(
    "an agent that shares the folder of the last install has the skill too",
    async () => {
      const { stderr, stdout } = await install(
        signalWhileWriting("codex", "SIGINT"),
        ["codex", "junie", "cursor"]
      );

      expect(stdout).toContain("Codex →");
      expect(stdout).toContain("Cursor →");
      expect(stderr).toBe(`  ⚠ Junie: ${NOT_INSTALLED}\n`);
    },
    TIMEOUT_MS
  );

  test(
    "does not wait for a folder that does not answer",
    async () => {
      const { code, stderr, stdout } = await install(`
        import fsPromises from "node:fs/promises";
        const { lstat } = fsPromises;

        fsPromises.lstat = (file) => {
          if (!file.startsWith(${JSON.stringify(path.join(home, ".continue"))})) {
            return lstat(file);
          }

          process.kill(process.pid, "SIGINT");
          setInterval(() => {}, 1000);

          return new Promise(() => {});
        };
      `);

      expect(AGENTS.map(skillOf)).toEqual(["new", "old", "old"]);
      expect(stdout).toContain("Claude Code →");
      expect(stderr).toBe(
        [
          "  ⚠ Continue: stopped while its skill was being written. Run the install again",
          `  ⚠ Junie: ${NOT_INSTALLED}`,
          "",
        ].join("\n")
      );
      expect(code).toBe(130);
    },
    TIMEOUT_MS
  );
});

test(
  "an install that is not cut names every agent in turn and exits 0",
  async () => {
    const { code, stderr, stdout } = await install("");

    expect(stdout).toBe(
      [
        `  ✔ Claude Code → ${skillFolder("claude-code")}`,
        `  ✔ Continue → ${skillFolder("continue")}`,
        `  ✔ Junie → ${skillFolder("junie")}`,
        "",
        "  The agent can now run /docker-doctor to scan and triage any project.",
        "",
      ].join("\n")
    );
    expect(stderr).toBe("");
    expect(code).toBe(0);
  },
  TIMEOUT_MS
);

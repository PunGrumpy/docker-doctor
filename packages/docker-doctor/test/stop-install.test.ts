import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Runs the built CLI in a home of its own, with a file loaded before it that
// raises a signal at a known moment.

const CLI = path.join(import.meta.dir, "..", "dist", "cli.mjs");
const RUN_TIMEOUT_MS = 20_000;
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
      timeout: RUN_TIMEOUT_MS,
    }
  );

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { code: proc.exitCode, signal: proc.signalCode, stderr, stdout };
};

const signalWhileWriting = (agent: Agent, ...signals: string[]): string => `
  import fs from "node:fs";
  const { renameSync } = fs;

  fs.renameSync = (from, to) => {
    renameSync(from, to);

    if (from === ${JSON.stringify(skillFolder(agent))}) {
      for (const signal of ${JSON.stringify(signals)}) {
        process.kill(process.pid, signal);
      }
    }
  };
`;

// Raises a signal when the install first looks at the folder of an agent, and
// answers after `milliseconds`, or never.
const signalAndWait = (agent: Agent, milliseconds: number | null): string => `
  import fsPromises from "node:fs/promises";
  import { setTimeout as sleep } from "node:timers/promises";
  const { lstat } = fsPromises;
  const folder = ${JSON.stringify(path.join(home, FOLDERS[agent]))};
  const milliseconds = ${milliseconds};
  let isFirst = true;

  fsPromises.lstat = async (file) => {
    if (isFirst && file.startsWith(folder)) {
      isFirst = false;
      setInterval(() => {}, 1000);
      process.kill(process.pid, "SIGINT");

      await (milliseconds === null
        ? new Promise(() => {})
        : sleep(milliseconds));
    }

    return await lstat(file);
  };
`;

// A folder that cannot be swapped gets its files one by one.
const refuseSwap = (then: string): string => `
  import fs from "node:fs";
  const { renameSync } = fs;

  fs.renameSync = (from, to) => {
    if (from === ${JSON.stringify(skillFolder("continue"))}) {
      ${then}
      throw Object.assign(new Error("no swap"), { code: "EXDEV" });
    }

    renameSync(from, to);
  };
`;

// Longer than a stopped command waits for the install that runs.
const WAIT_UNTIL_TIME_IS_UP =
  "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);";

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
      const { code, stderr, stdout } = await install(
        signalAndWait("continue", null)
      );

      expect(AGENTS.map(skillOf)).toEqual(["new", "old", "old"]);
      expect(stdout).toContain("Claude Code →");
      expect(stderr).toBe(
        `  ⚠ Continue: ${NOT_INSTALLED}\n  ⚠ Junie: ${NOT_INSTALLED}\n`
      );
      expect(code).toBe(130);
    },
    TIMEOUT_MS
  );

  test(
    "an agent has the skill of a shared folder also when the time is up",
    async () => {
      const { stderr, stdout } = await install(signalAndWait("junie", null), [
        "codex",
        "junie",
        "cursor",
      ]);

      expect(skillOf("cursor")).toBe("new");
      expect(stdout).toContain("Codex →");
      expect(stdout).toContain("Cursor →");
      expect(stderr).toBe(`  ⚠ Junie: ${NOT_INSTALLED}\n`);
    },
    TIMEOUT_MS
  );

  test(
    "a skill that is there when the time is up counts as installed",
    async () => {
      const { stderr, stdout } = await install(`
        ${signalAndWait("continue", 100)}
        import fs from "node:fs";
        const { renameSync } = fs;

        fs.renameSync = (from, to) => {
          renameSync(from, to);

          if (to === ${JSON.stringify(skillFolder("continue"))}) {
            ${WAIT_UNTIL_TIME_IS_UP}
          }
        };
      `);

      expect(AGENTS.map(skillOf)).toEqual(["new", "new", "old"]);
      expect(stdout).toContain("Continue →");
      expect(stderr).toBe(`  ⚠ Junie: ${NOT_INSTALLED}\n`);
    },
    TIMEOUT_MS
  );

  test(
    "starts no copy when the time is up",
    async () => {
      const { stderr } = await install(
        signalAndWait("continue", 100) + refuseSwap(WAIT_UNTIL_TIME_IS_UP)
      );

      expect(AGENTS.map(skillOf)).toEqual(["new", "old", "old"]);
      expect(stderr).toBe(
        `  ⚠ Continue: ${NOT_INSTALLED}\n  ⚠ Junie: ${NOT_INSTALLED}\n`
      );
    },
    TIMEOUT_MS
  );

  test(
    "says that a copy which is cut can be incomplete",
    async () => {
      const { stderr } = await install(`
        ${refuseSwap("")}
        import fsPromises from "node:fs/promises";
        const { rm } = fsPromises;

        fsPromises.rm = async (target, options) => {
          await rm(target, options);
          setInterval(() => {}, 1000);
          process.kill(process.pid, "SIGINT");
          await new Promise(() => {});
        };
      `);

      expect(fs.existsSync(skillFolder("continue"))).toBe(false);
      expect(stderr).toBe(
        [
          "  ⚠ Continue: stopped while its skill was being written, so it can be incomplete. Run the install again",
          `  ⚠ Junie: ${NOT_INSTALLED}`,
          "",
        ].join("\n")
      );
    },
    TIMEOUT_MS
  );

  test(
    "the first of two signals gives the exit code",
    async () => {
      const { code } = await install(
        signalWhileWriting("continue", "SIGTERM", "SIGINT")
      );

      expect(code).toBe(143);
    },
    TIMEOUT_MS
  );

  test.each([
    [
      "is done",
      `
        const { write } = process.stdout;

        process.stdout.write = function (text, ...rest) {
          if (text.includes("can now run")) {
            process.kill(process.pid, "SIGINT");
          }

          return write.call(this, text, ...rest);
        };
      `,
      "",
    ],
    [
      "has no skill to install",
      `
        import fs from "node:fs";
        const { existsSync } = fs;
        let isFound = false;

        fs.existsSync = (file) => {
          if (!String(file).endsWith("SKILL.md")) {
            return existsSync(file);
          }

          if (isFound) {
            process.kill(process.pid, "SIGINT");

            return false;
          }

          isFound = existsSync(file);

          return isFound;
        };
      `,
      "Failed to install the skill.\n",
    ],
  ])(
    "a signal ends a command that %s",
    async (_case, before, message) => {
      // The interval keeps the process, so only the signal ends it.
      const { code, stderr } = await install(
        `${before}\nsetInterval(() => {}, 1000);`
      );

      expect(stderr).toBe(message);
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

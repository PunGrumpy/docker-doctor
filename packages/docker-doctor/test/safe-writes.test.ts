import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  getSkillSourceDirectory,
  installSkillForAgents,
} from "../src/agents/skill-install";

const CLI = path.join(import.meta.dir, "..", "dist", "cli.mjs");

const sourceUrl = (file: string): string =>
  JSON.stringify(new URL(`../src/${file}`, import.meta.url).href);

const SKILL = ".claude/skills/docker-doctor";
const RUNS_AT_ONCE = 8;
const SLOW_TEST_MS = 60_000;

// An overlay mount leaves a folder in its work folder that nobody may read.
const removeWithLayers = (directory: string): void => {
  const locked = path.join(directory, "work", "work");

  if (fs.existsSync(locked)) {
    fs.chmodSync(locked, 0o700);
  }

  fs.rmSync(directory, { force: true, recursive: true });
};

let temp = "";
let project = "";

beforeEach(() => {
  temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dd-safe-")));
  project = path.join(temp, "project");
  fs.mkdirSync(project);
});

afterEach(() => {
  removeWithLayers(temp);
});

const writeOldSkill = (root: string): void => {
  fs.mkdirSync(path.join(root, SKILL, "references"), { recursive: true });
  fs.writeFileSync(path.join(root, SKILL, "SKILL.md"), "old");
  fs.writeFileSync(path.join(root, SKILL, "references", "gone.md"), "old");
};

const listFiles = (directory: string): string[] =>
  fs
    .readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) =>
      path.relative(directory, path.join(entry.parentPath, entry.name))
    )
    .toSorted();

const SKILL_FILES = listFiles(getSkillSourceDirectory() ?? "");

// No variable of the shell that runs the tests, because some of them move the
// folders the skill goes to.
const cleanEnv = () => ({
  HOME: temp,
  PATH: process.env.PATH ?? "",
  TMPDIR: temp,
});

describe("install", () => {
  test(
    `${RUNS_AT_ONCE} at once all succeed and leave one whole skill`,
    async () => {
      writeOldSkill(project);

      const exitCodes = await Promise.all(
        Array.from({ length: RUNS_AT_ONCE }, async () => {
          const proc = Bun.spawn(
            ["node", CLI, "install", "--agent", "claude-code"],
            { cwd: project, env: cleanEnv(), stdout: "ignore" }
          );

          return await proc.exited;
        })
      );

      expect(exitCodes).toEqual(Array.from({ length: RUNS_AT_ONCE }, () => 0));
      expect(listFiles(path.join(project, SKILL))).toEqual(SKILL_FILES);
      expect(fs.readdirSync(path.join(project, ".claude/skills"))).toEqual([
        "docker-doctor",
      ]);
    },
    SLOW_TEST_MS
  );
});

const linkSkillsTo = (to: string): void => {
  fs.mkdirSync(path.join(project, ".claude"), { recursive: true });
  fs.symlinkSync(to, path.join(project, ".claude", "skills"));
};

const installClaude = async () =>
  await installSkillForAgents(["claude-code"], { projectRoot: project });

describe("a skills folder that is a link", () => {
  test("is refused when it leads out of the repository", async () => {
    const outside = path.join(temp, "outside");
    fs.mkdirSync(path.join(project, ".git"));
    fs.mkdirSync(outside);
    linkSkillsTo(outside);

    const result = await installClaude();

    expect(result?.installed).toEqual([]);
    expect(result?.failed[0]?.error).toContain(
      `links to ${outside}, which is outside the project`
    );
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  test("is followed when no .git says where the project ends", async () => {
    const shared = path.join(temp, "shared");
    fs.mkdirSync(shared);
    linkSkillsTo("../../shared");

    const result = await installClaude();

    expect(result?.failed).toEqual([]);
    expect(fs.existsSync(path.join(shared, "docker-doctor", "SKILL.md"))).toBe(
      true
    );
  });

  test("is followed when it stays in the repository", async () => {
    fs.mkdirSync(path.join(temp, ".git"));
    fs.mkdirSync(path.join(temp, "shared"));
    linkSkillsTo("../../shared");

    const result = await installClaude();

    expect(result?.failed).toEqual([]);
    expect(
      fs.existsSync(path.join(temp, "shared/docker-doctor/SKILL.md"))
    ).toBe(true);
  });

  test.each([
    ["missing", "is a link to a folder that does not exist"],
    ["skills", "is a link that leads back to itself"],
  ])("to %s says what is wrong with it", async (to, message) => {
    fs.mkdirSync(path.join(project, ".git"));
    linkSkillsTo(to);

    const result = await installClaude();

    expect(result?.failed[0]?.error).toContain(message);
    expect(result?.failed[0]?.error).not.toContain("outside");
  });
});

describe("installSkillForAgents", () => {
  test("leaves a link to the skill of this package alone", async () => {
    const source = getSkillSourceDirectory() ?? "";
    fs.mkdirSync(path.join(project, ".claude/skills"), { recursive: true });
    fs.symlinkSync(source, path.join(project, SKILL));

    const result = await installClaude();

    expect(result?.failed).toEqual([]);
    expect(fs.readlinkSync(path.join(project, SKILL))).toBe(source);
  });

  test("names each agent once and writes a shared directory once", async () => {
    const result = await installSkillForAgents(
      ["codex", "cursor", "codex", "claude-code"],
      { projectRoot: project }
    );

    expect(result?.installed.map(({ agent }) => agent)).toEqual([
      "codex",
      "cursor",
      "claude-code",
    ]);
    expect(result?.failed).toEqual([]);
  });
});

// A process that may write no file longer than one block stands in for a disk
// that fills up half way.
const runOnFullDisk = async (script: string): Promise<number> => {
  const file = path.join(temp, "script.ts");
  fs.writeFileSync(file, script);

  const proc = Bun.spawn(
    ["sh", "-c", 'ulimit -f 1; exec "$0" "$@"', process.execPath, file],
    { stderr: "ignore", stdout: "ignore" }
  );

  return await proc.exited;
};

// More than one block, whatever the size of a block is.
const LONG = "x".repeat(200);

describe.skipIf(process.platform === "win32")("on a disk that fills up", () => {
  test("the old workflow stays whole", async () => {
    const scanned = path.join(
      project,
      ...Array.from({ length: 10 }, () => LONG)
    );

    const workflow = path.join(project, ".github/workflows/docker-doctor.yml");
    fs.mkdirSync(path.join(project, ".git"));
    fs.mkdirSync(scanned, { recursive: true });
    fs.mkdirSync(path.dirname(workflow), { recursive: true });
    fs.writeFileSync(workflow, "old");

    const exitCode = await runOnFullDisk(
      `import { scaffoldActionWorkflow } from ${sourceUrl("workflow-scaffold.ts")};
await scaffoldActionWorkflow({
  actionRef: "PunGrumpy/docker-doctor@v1",
  confirmOverwrite: async () => true,
  rootDir: ${JSON.stringify(scanned)},
});`
    );

    expect(exitCode).not.toBe(0);
    expect(fs.readFileSync(workflow, "utf-8")).toBe("old");
    expect(fs.readdirSync(path.dirname(workflow))).toEqual([
      "docker-doctor.yml",
    ]);
  });

  test("the old .docker-doctor folder stays whole", async () => {
    const directory = path.join(project, ".docker-doctor");
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, "diagnostics.json"), "old");

    const exitCode = await runOnFullDisk(
      `import { writeDiagnosticsDirectory } from ${sourceUrl("agents/diagnostics-dir.ts")};
const diagnostics = Array.from({ length: 20 }, (_, line) => ({
  category: "Security",
  file: "Dockerfile",
  fingerprint: "0123456789abcdef",
  help: "Fix it.",
  line,
  message: ${JSON.stringify(LONG)},
  rule: "docker-doctor/no-root-user",
  severity: "warning",
}));
await writeDiagnosticsDirectory(
  diagnostics,
  {
    diagnostics,
    failures: [],
    project: { composeFiles: [], dockerfiles: [] },
    suppressed: [],
  },
  ${JSON.stringify(project)}
);`
    );

    expect(exitCode).not.toBe(0);
    expect(listFiles(directory)).toEqual(["diagnostics.json"]);
    expect(
      fs.readFileSync(path.join(directory, "diagnostics.json"), "utf-8")
    ).toBe("old");
    expect(fs.readdirSync(project)).toEqual([".docker-doctor"]);
  });
});

// Runs `command` in a project whose files come from a lower layer, as after
// `COPY . .` in an image. A folder from there cannot be renamed.
const runInLowerLayer = (command: string[]) => {
  const [upper, work, merged] = ["upper", "work", "merged"].map((name) =>
    path.join(temp, name)
  );

  for (const directory of [upper, work, merged]) {
    fs.mkdirSync(directory);
  }

  return Bun.spawnSync(
    [
      "unshare",
      "-rm",
      "sh",
      "-c",
      `mount -t overlay overlay -o "lowerdir=$1,upperdir=$2,workdir=$3" "$4" || exit 99
cd "$4"
shift 4
"$@" || exit
cp -R . "$HOME/result"`,
      "sh",
      project,
      upper,
      work,
      merged,
      ...command,
    ],
    { env: cleanEnv() }
  );
};

// A Linux machine can keep users from making a mount of their own.
// replace-atomically.test.ts fails that rename without one.
const canMountLayers = (): boolean => {
  if (Bun.which("unshare") === null) {
    return false;
  }

  const probe = fs.mkdtempSync(path.join(os.tmpdir(), "dd-layers-"));

  try {
    return (
      Bun.spawnSync([
        "unshare",
        "-rm",
        "sh",
        "-c",
        `cd "$1" && mkdir low up work m && mount -t overlay overlay -o lowerdir=low,upperdir=up,workdir=work m`,
        "sh",
        probe,
      ]).exitCode === 0
    );
  } finally {
    removeWithLayers(probe);
  }
};

describe.skipIf(!canMountLayers())("in a lower image layer", () => {
  test("install updates the skill", () => {
    writeOldSkill(project);

    const { exitCode } = runInLowerLayer([
      "node",
      CLI,
      "install",
      "--agent",
      "claude-code",
    ]);

    expect(exitCode).toBe(0);
    expect(listFiles(path.join(temp, "result", SKILL))).toEqual(SKILL_FILES);
  });

  test("the handoff writes .docker-doctor again", () => {
    fs.mkdirSync(path.join(project, ".docker-doctor"));
    fs.writeFileSync(path.join(project, ".docker-doctor", "old.txt"), "old");
    const script = path.join(temp, "script.ts");

    fs.writeFileSync(
      script,
      `import { writeDiagnosticsDirectory } from ${sourceUrl("agents/diagnostics-dir.ts")};
await writeDiagnosticsDirectory(
  [],
  {
    diagnostics: [],
    failures: [],
    project: { composeFiles: [], dockerfiles: [] },
    suppressed: [],
  },
  process.cwd()
);`
    );

    const { exitCode } = runInLowerLayer([process.execPath, script]);

    expect(exitCode).toBe(0);
    expect(listFiles(path.join(temp, "result", ".docker-doctor"))).toEqual([
      ".gitignore",
      "diagnostics.json",
    ]);
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  getSkillSourceDirectory,
  installSkillForAgents,
} from "../src/agents/skill-install";
import { scaffoldActionWorkflow } from "../src/workflow-scaffold";
import { pinDirectory } from "./pin-directory";

const CLI = path.join(import.meta.dir, "..", "dist", "cli.mjs");

const sourceUrl = (file: string): string =>
  JSON.stringify(new URL(`../src/${file}`, import.meta.url).href);

const SKILL = ".claude/skills/docker-doctor";
const RUNS_AT_ONCE = 8;
const SLOW_TEST_MS = 60_000;

// Two installs at once collided in nine of ten projects.
const SHARED_FOLDER_PROJECTS = 4;

// An overlay mount leaves a folder in its work folder that nobody may read.
const removeWithLayers = (directory: string): void => {
  const unreadable = path.join(directory, "work", "work");

  if (fs.existsSync(unreadable)) {
    fs.chmodSync(unreadable, 0o700);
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

const locked: string[] = [];

// Root may write anywhere, and Windows has no modes.
const isPlainUser = process.platform !== "win32" && process.getuid?.() !== 0;

const lock = (directory: string): void => {
  fs.chmodSync(directory, 0o500);
  locked.push(directory);
};

afterEach(() => {
  for (const directory of locked.splice(0)) {
    if (fs.existsSync(directory)) {
      fs.chmodSync(directory, 0o700);
    }
  }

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

const linkReferencesOut = (): string => {
  const outside = path.join(temp, "outside");
  fs.mkdirSync(path.join(project, ".git"));
  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(project, SKILL), { recursive: true });
  fs.symlinkSync(outside, path.join(project, SKILL, "references"));

  return outside;
};

describe("a link inside the old skill", () => {
  test.each([
    ["swapped", false],
    ["copied", true],
  ])("is removed when the skill is %s", async (_name, isPinned) => {
    const outside = linkReferencesOut();
    const unpin = isPinned ? pinDirectory(path.join(project, SKILL)) : null;

    const result = await installClaude();
    unpin?.();

    expect(result?.failed).toEqual([]);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(listFiles(path.join(project, SKILL))).toEqual(SKILL_FILES);
  });

  test.skipIf(!isPlainUser)(
    "is refused when it cannot be removed",
    async () => {
      const outside = linkReferencesOut();
      lock(path.join(project, SKILL));

      const result = await installClaude();

      expect(result?.failed[0]?.error).toContain("is outside the project");
      expect(fs.readdirSync(outside)).toEqual([]);
    }
  );

  test.skipIf(!isPlainUser)(
    "is refused for a file that cannot be removed",
    async () => {
      const outside = path.join(temp, "notes.md");
      fs.writeFileSync(outside, "mine");
      fs.mkdirSync(path.join(project, ".git"));
      fs.mkdirSync(path.join(project, SKILL), { recursive: true });
      fs.symlinkSync(outside, path.join(project, SKILL, "SKILL.md"));
      lock(path.join(project, SKILL));

      const result = await installClaude();

      expect(result?.failed[0]?.error).toContain("is outside the project");
      expect(fs.readFileSync(outside, "utf-8")).toBe("mine");
    }
  );
});

describe("where a folder cannot be swapped", () => {
  test("the new skill replaces every old file", async () => {
    writeOldSkill(project);
    const unpin = pinDirectory(path.join(project, SKILL));

    const result = await installClaude();
    unpin();

    expect(result?.failed).toEqual([]);
    expect(listFiles(path.join(project, SKILL))).toEqual(SKILL_FILES);
  });

  test.skipIf(!isPlainUser)(
    "a skills folder that is read-only still gets the new skill",
    async () => {
      writeOldSkill(project);
      lock(path.join(project, ".claude/skills"));

      const result = await installClaude();

      expect(result?.failed).toEqual([]);
      const installed = listFiles(path.join(project, SKILL));
      expect(SKILL_FILES.filter((file) => !installed.includes(file))).toEqual(
        []
      );
      expect(
        fs.readFileSync(path.join(project, SKILL, "SKILL.md"), "utf-8")
      ).not.toBe("old");
    }
  );

  test.skipIf(!isPlainUser)(
    "a skill that nothing may write to fails with the reason of the system",
    async () => {
      writeOldSkill(project);
      fs.chmodSync(path.join(project, SKILL, "SKILL.md"), 0o400);
      lock(path.join(project, SKILL));
      lock(path.join(project, ".claude/skills"));

      const result = await installClaude();

      expect(result?.installed).toEqual([]);
      expect(result?.failed.map(({ error }) => error)).toEqual([
        expect.stringMatching(/\b(?:EACCES|EPERM)\b/u),
      ]);
    }
  );
});

const overwriteWorkflow = async (
  mode: number,
  isFolderLocked = false
): Promise<string> => {
  const workflow = path.join(project, ".github/workflows/docker-doctor.yml");
  fs.mkdirSync(path.join(project, ".git"));
  fs.mkdirSync(path.dirname(workflow), { recursive: true });
  fs.writeFileSync(workflow, "old");
  fs.chmodSync(workflow, mode);

  if (isFolderLocked) {
    lock(path.dirname(workflow));
  }

  try {
    await scaffoldActionWorkflow({
      actionRef: "PunGrumpy/docker-doctor@v1",
      confirmOverwrite: async () => await Promise.resolve(true),
      rootDir: project,
    });
  } catch {
    // The file says what happened.
  }

  expect(fs.statSync(workflow).mode % 0o1000).toBe(mode);
  fs.chmodSync(workflow, 0o600);

  return fs.readFileSync(workflow, "utf-8");
};

describe.skipIf(!isPlainUser)("a workflow file", () => {
  test("that can be written but not read is replaced", async () => {
    expect(await overwriteWorkflow(0o200)).toStartWith("name: Docker Doctor");
  });

  test("in a folder that is read-only is still replaced", async () => {
    expect(await overwriteWorkflow(0o600, true)).toStartWith(
      "name: Docker Doctor"
    );
  });

  test("that is read-only stays", async () => {
    expect(await overwriteWorkflow(0o444)).toBe("old");
  });
});

// The package in a folder of its own, so a test may write next to its skill.
const copyPackage = (): string => {
  const root = path.join(import.meta.dir, "..");
  const copy = path.join(temp, "package");
  fs.mkdirSync(copy);

  for (const name of ["dist", "skill", "package.json"]) {
    fs.cpSync(path.join(root, name), path.join(copy, name), {
      recursive: true,
    });
  }

  return copy;
};

// `.claude/skills` and `.agents/skills` are one folder here.
const installBoth = async (root: string): Promise<number> => {
  const shared = path.join(root, ".agents/skills");
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.mkdirSync(path.join(root, ".claude"));
  fs.mkdirSync(path.join(shared, "docker-doctor"), { recursive: true });
  fs.writeFileSync(path.join(shared, "docker-doctor/SKILL.md"), "old");
  fs.symlinkSync("../.agents/skills", path.join(root, ".claude/skills"));
  // Read-only, so the skill is written in place and not swapped.
  lock(shared);

  const proc = Bun.spawn(
    ["node", CLI, "install", "--agent", "claude-code", "cursor"],
    { cwd: root, env: cleanEnv(), stderr: "ignore", stdout: "ignore" }
  );

  return await proc.exited;
};

describe("installSkillForAgents", () => {
  test("a skills folder that links to the skill itself still gets one", async () => {
    const copy = copyPackage();
    linkSkillsTo(path.join(copy, "skill", "docker-doctor"));

    const proc = Bun.spawn(
      [
        "node",
        path.join(copy, "dist", "cli.mjs"),
        "install",
        "--agent",
        "claude-code",
      ],
      { cwd: project, env: cleanEnv(), stdout: "ignore" }
    );

    expect(await proc.exited).toBe(0);
    expect(listFiles(path.join(project, SKILL))).toEqual(SKILL_FILES);
  });

  test("a package that lost its skill says so and fails", async () => {
    const copy = copyPackage();
    fs.rmSync(path.join(copy, "skill"), { recursive: true });

    const proc = Bun.spawn(
      [
        "node",
        path.join(copy, "dist", "cli.mjs"),
        "install",
        "--agent",
        "claude-code",
      ],
      { cwd: project, env: cleanEnv(), stderr: "pipe", stdout: "pipe" }
    );

    expect(await new Response(proc.stdout).text()).toBe("");
    expect(await new Response(proc.stderr).text()).toBe(
      "Bundled skill not found — this looks like a broken installation.\n"
    );
    expect(await proc.exited).toBe(1);
    expect(fs.readdirSync(project)).toEqual([]);
  });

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

  test.skipIf(!isPlainUser)(
    "two agents that reach one folder through a link install in turn",
    async () => {
      const roots = Array.from({ length: SHARED_FOLDER_PROJECTS }, (_, index) =>
        path.join(temp, `shared-${index}`)
      );

      expect(await Promise.all(roots.map(installBoth))).toEqual(
        roots.map(() => 0)
      );

      for (const root of roots) {
        expect(
          listFiles(path.join(root, ".agents/skills/docker-doctor"))
        ).toEqual(SKILL_FILES);
      }
    },
    SLOW_TEST_MS
  );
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

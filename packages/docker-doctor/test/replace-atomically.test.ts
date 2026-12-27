import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createRandom } from "../../core/test/random";
import { installSkillForAgents } from "../src/agents/skill-install";
import { replaceDirectory, replaceFile } from "../src/replace-atomically";

// No process has this id. Linux and macOS give out smaller ones.
const DEAD_PID = 99_999_999;

const SEEDS = 200;

const MODULE = new URL("../src/replace-atomically.ts", import.meta.url).href;

let temp = "";
let target = "";

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-replace-"));
  target = path.join(temp, "skills", "docker-doctor");
});

afterEach(() => {
  fs.rmSync(temp, { force: true, recursive: true });
});

const files = (directory: string): Record<string, string> =>
  Object.fromEntries(
    fs
      .readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = path.join(entry.parentPath, entry.name);

        return [path.relative(directory, file), fs.readFileSync(file, "utf-8")];
      })
  );

const fillWith =
  (contents: Record<string, string>) =>
  async (directory: string): Promise<void> => {
    for (const [name, content] of Object.entries(contents)) {
      const file = path.join(directory, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }

    await Promise.resolve();
  };

const errorOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;

    return "";
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
};

const OLD = { "SKILL.md": "old", "references/gone.md": "old" };
const NEW = { "SKILL.md": "new", "references/explain.md": "new" };

describe("replaceDirectory", () => {
  test("leaves only the new files", async () => {
    await replaceDirectory(target, fillWith(OLD));
    await replaceDirectory(target, fillWith(NEW));

    expect(files(target)).toEqual(NEW);
    expect(fs.readdirSync(path.dirname(target))).toEqual(["docker-doctor"]);
  });

  test("shows the old directory until the new one is complete", async () => {
    await replaceDirectory(target, fillWith(OLD));

    await replaceDirectory(target, async (directory) => {
      await fillWith(NEW)(directory);

      expect(files(target)).toEqual(OLD);
    });
  });

  test("keeps the old directory when a write fails", async () => {
    await replaceDirectory(target, fillWith(OLD));

    const failed = replaceDirectory(target, async (directory) => {
      await fillWith({ "SKILL.md": "half" })(directory);
      throw new Error("no space left on device");
    });

    expect(await errorOf(failed)).toBe("no space left on device");
    expect(files(target)).toEqual(OLD);
    expect(fs.readdirSync(path.dirname(target))).toEqual(["docker-doctor"]);
  });

  test("replaces a link, not what it points at", async () => {
    const elsewhere = path.join(temp, "elsewhere");
    await fillWith(OLD)(elsewhere);
    fs.mkdirSync(path.dirname(target));
    fs.symlinkSync(elsewhere, target);

    await replaceDirectory(target, fillWith(NEW));

    expect(files(target)).toEqual(NEW);
    expect(files(elsewhere)).toEqual(OLD);
  });

  test("an exit half way leaves the old directory and nothing beside it", () => {
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "SKILL.md"), "old");

    const script = `
      import fs from "node:fs";
      import { replaceDirectory } from ${JSON.stringify(MODULE)};
      await replaceDirectory(${JSON.stringify(target)}, async (directory) => {
        fs.writeFileSync(directory + "/SKILL.md", "new");
        process.exit(130);
      });
    `;

    const run = Bun.spawnSync([process.execPath, "-e", script]);

    expect(run.exitCode).toBe(130);
    expect(files(target)).toEqual({ "SKILL.md": "old" });
    expect(fs.readdirSync(path.dirname(target))).toEqual(["docker-doctor"]);
  });

  test("clears what a killed run left and leaves a running one alone", async () => {
    const skills = path.dirname(target);
    const running = `.docker-doctor.docker-doctor-${process.pid}-x`;

    fs.mkdirSync(path.join(skills, running), { recursive: true });
    fs.mkdirSync(
      path.join(skills, `.docker-doctor.docker-doctor-${DEAD_PID}-x`, "new"),
      { recursive: true }
    );

    await replaceDirectory(target, fillWith(NEW));

    expect(fs.readdirSync(skills).toSorted()).toEqual([
      running,
      "docker-doctor",
    ]);
  });

  test(`${SEEDS} seeds of runs at once each leave one whole copy`, async () => {
    const wrong: number[] = [];

    const runSeed = async (seed: number): Promise<void> => {
      const random = createRandom(seed);
      const place = path.join(temp, String(seed), "docker-doctor");

      const copies = Array.from(
        { length: 2 + Math.floor(random() * 4) },
        (_, copy) => ({
          contents: { "SKILL.md": `copy ${copy}`, "a/b.md": `copy ${copy}` },
          delay: random() * 3,
        })
      );

      await Promise.all(
        copies.map(async ({ contents, delay }) => {
          await Bun.sleep(delay);
          await replaceDirectory(place, async (directory) => {
            await fillWith(contents)(directory);
            await Bun.sleep(delay);
          });
        })
      );

      const left = files(place);

      if (
        left["SKILL.md"] !== left["a/b.md"] ||
        fs.readdirSync(path.dirname(place)).length !== 1
      ) {
        wrong.push(seed);
      }
    };

    await Promise.all(
      Array.from({ length: SEEDS }, async (_, i) => {
        await runSeed(i + 1);
      })
    );

    expect(wrong).toEqual([]);
  });
});

describe("replaceFile", () => {
  // The file size limit stands in for a disk that fills up half way.
  test.skipIf(process.platform === "win32")(
    "keeps the old file when only half of the new one fits",
    async () => {
      const file = path.join(temp, "workflow.yml");
      const script = path.join(temp, "write.ts");
      fs.writeFileSync(file, "old");
      fs.writeFileSync(
        script,
        `import { replaceFile } from ${JSON.stringify(MODULE)};
await replaceFile(process.argv[2], "new ".repeat(10_000));
`
      );

      const proc = Bun.spawn(
        [
          "sh",
          "-c",
          'ulimit -f 1; exec "$0" "$@"',
          process.execPath,
          script,
          file,
        ],
        { stderr: "ignore", stdout: "ignore" }
      );

      expect(await proc.exited).not.toBe(0);
      expect(fs.readFileSync(file, "utf-8")).toBe("old");
    }
  );

  test("writes through a link and keeps the mode", async () => {
    const file = path.join(temp, "real.yml");
    const link = path.join(temp, "link.yml");
    fs.writeFileSync(file, "old", { mode: 0o640 });
    fs.symlinkSync(file, link);

    await replaceFile(link, "new");

    expect(fs.readFileSync(file, "utf-8")).toBe("new");
    expect(fs.statSync(file).mode % 0o1000).toBe(0o640);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });
});

describe("installSkillForAgents", () => {
  test("does not follow a skills link out of the project", async () => {
    const project = path.join(temp, "project");
    const outside = path.join(temp, "outside");
    fs.mkdirSync(path.join(project, ".claude"), { recursive: true });
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(project, ".claude", "skills"));

    const result = await installSkillForAgents(["claude-code"], {
      projectRoot: project,
    });

    expect(result?.installed).toEqual([]);
    expect(result?.failed[0]?.error).toContain("outside the project");
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  test("follows a skills link that stays in the repository", async () => {
    const project = path.join(temp, "services", "api");
    fs.mkdirSync(path.join(temp, ".git"));
    fs.mkdirSync(path.join(temp, ".claude"));
    fs.mkdirSync(project, { recursive: true });
    fs.symlinkSync("../../.claude", path.join(project, ".claude"));

    const result = await installSkillForAgents(["claude-code"], {
      projectRoot: project,
    });

    expect(result?.failed).toEqual([]);
    expect(
      fs.existsSync(path.join(temp, ".claude/skills/docker-doctor/SKILL.md"))
    ).toBe(true);
  });

  test("names each agent once and writes a shared directory once", async () => {
    const result = await installSkillForAgents(
      ["codex", "cursor", "codex", "claude-code"],
      { projectRoot: temp }
    );

    expect(result?.installed.map(({ agent }) => agent)).toEqual([
      "codex",
      "cursor",
      "claude-code",
    ]);
    expect(result?.failed).toEqual([]);
  });
});

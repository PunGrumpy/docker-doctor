import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createRandom } from "../../core/test/random";
import { swapDirectory, swapFile } from "../src/replace-atomically";
import type { NewFile, NewFiles } from "../src/replace-atomically";

// `REPLACE_SEEDS=20000` searches longer than CI does.
const SEEDS = Number(process.env.REPLACE_SEEDS ?? 400);

const SEARCH_TIMEOUT_MS = 60_000;

const MODULE = new URL("../src/replace-atomically.ts", import.meta.url).href;

// Root may write anywhere, and Windows has no modes.
const isPlainUser = process.platform !== "win32" && process.getuid?.() !== 0;

let temp = "";
let skills = "";
let target = "";

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-replace-"));
  skills = path.join(temp, "skills");
  target = path.join(skills, "docker-doctor");
});

const setModes = (directory: string, mode: number): void => {
  fs.chmodSync(directory, mode);

  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      setModes(path.join(directory, entry.name), mode);
    }
  }
};

const READ_ONLY = 0o500;

const readOnly = (directory: string): void => {
  fs.chmodSync(directory, READ_ONLY);
};

afterEach(() => {
  setModes(temp, 0o700);
  fs.rmSync(temp, { force: true, recursive: true });
});

type Contents = Record<string, string>;

const files = (directory: string): Contents =>
  Object.fromEntries(
    fs
      .readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = path.join(entry.parentPath, entry.name);

        return [path.relative(directory, file), fs.readFileSync(file, "utf-8")];
      })
  );

const toFiles = (contents: Contents): NewFiles =>
  new Map(
    Object.entries(contents).map(([name, content]): [string, NewFile] => [
      name,
      { content },
    ])
  );

const write = (directory: string, contents: Contents): void => {
  for (const [name, content] of Object.entries(contents)) {
    const file = path.join(directory, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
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

type FileCall = "chmodSync" | "mkdirSync" | "renameSync" | "writeFileSync";

interface WatchedCall {
  call: FileCall;
  file: string;
}

class CodedError extends Error {
  readonly code: string;
  override readonly name = "CodedError";

  constructor(code: string, call: string) {
    super(`${code}: injected into ${call}`);
    this.code = code;
  }
}

const HALF_WRITTEN = new Set(["EIO", "ENOSPC"]);

const breaksOff = (error: unknown): error is CodedError =>
  error instanceof CodedError && HALF_WRITTEN.has(error.code);

// Runs `before` ahead of each of these calls that `run` makes, and lets it
// fail them by throwing. `run` does all of its work before it first waits, so
// the calls are watched only until it returns.
const watchCalls = async (
  before: (watched: WatchedCall) => void,
  run: () => Promise<void>
): Promise<void> => {
  const real = { ...fs };
  let isWatching = true;

  const watch = (call: FileCall, file: string): void => {
    if (isWatching) {
      isWatching = false;

      try {
        before({ call, file });
      } finally {
        isWatching = true;
      }
    }
  };

  const spies = [
    spyOn(fs, "chmodSync").mockImplementation((file, mode) => {
      watch("chmodSync", String(file));
      real.chmodSync(file, mode);
    }),
    spyOn(fs, "mkdirSync").mockImplementation((file, options) => {
      watch("mkdirSync", String(file));

      return real.mkdirSync(file, options);
    }),
    spyOn(fs, "renameSync").mockImplementation((from, to) => {
      watch("renameSync", String(from));
      real.renameSync(from, to);
    }),
    spyOn(fs, "writeFileSync").mockImplementation((file, content, options) => {
      try {
        watch("writeFileSync", String(file));
      } catch (error: unknown) {
        // A write that breaks off has written the start by then.
        if (breaksOff(error)) {
          real.writeFileSync(file, "h", options);
        }

        throw error;
      }

      real.writeFileSync(file, content, options);
    }),
  ];

  let running: Promise<void>;

  try {
    running = run();
  } finally {
    for (const spy of spies) {
      spy.mockRestore();
    }
  }

  await running;
};

describe("swapDirectory", () => {
  test("leaves only the new files", async () => {
    await swapDirectory(target, toFiles(OLD));
    await swapDirectory(target, toFiles(NEW));

    expect(files(target)).toEqual(NEW);
    expect(fs.readdirSync(skills)).toEqual(["docker-doctor"]);
  });

  test("replaces a link, not what it points at", async () => {
    const elsewhere = path.join(temp, "elsewhere");
    write(elsewhere, OLD);
    fs.mkdirSync(skills);
    fs.symlinkSync(elsewhere, target);

    await swapDirectory(target, toFiles(NEW));

    expect(files(target)).toEqual(NEW);
    expect(files(elsewhere)).toEqual(OLD);
  });
});

const CODES = ["EACCES", "EIO", "ENOSPC", "EPERM", "EROFS", "EXDEV"];

// What a place refuses whatever else goes wrong, by the name of the place.
const PLACES = [
  { name: "anywhere", refuses: () => null },
  // A skill from a lower image layer in a container.
  {
    name: "lower layer",
    refuses: ({ call, file }: WatchedCall) =>
      call === "renameSync" && file === target ? "EXDEV" : null,
  },
  {
    name: "read-only folder",
    refuses: ({ call, file }: WatchedCall) =>
      call === "mkdirSync" && file !== skills ? "EACCES" : null,
  },
];

const pick = <T>(random: () => number, values: readonly T[]): T =>
  values[Math.floor(random() * values.length)];

const CALLS_TO_FAIL = 14;

// Fails one call, which the seed picks, or all calls of its kind from then on.
const failCalls = (random: () => number) => {
  const place = pick(random, PLACES);
  const failAt = 1 + Math.floor(random() * CALLS_TO_FAIL);
  const code = pick(random, CODES);
  const lasts = random() < 0.3;
  let calls = 0;
  let failing: FileCall | null = null;

  // Nothing can put an old copy back on a disk that takes no write at all.
  const isFailing = ({ call }: WatchedCall): boolean =>
    calls === failAt || (lasts && call === failing && call !== "writeFileSync");

  return {
    before: (watched: WatchedCall): void => {
      calls += 1;
      const refused = place.refuses(watched);

      if (refused !== null) {
        throw new CodedError(refused, watched.call);
      }

      if (isFailing(watched)) {
        failing = watched.call;
        throw new CodedError(code, watched.call);
      }
    },
    describe: (): string =>
      `${code} on ${failing} ${failAt}${lasts ? " and later" : ""}, ${place.name}`,
  };
};

const contentsOf = (directory: string): Contents =>
  fs.existsSync(directory) ? files(directory) : {};

const allSeeds = async (
  run: (seed: number) => Promise<string | null>
): Promise<string[]> => {
  const results = await Promise.all(
    Array.from({ length: SEEDS }, async (_, i) => await run(i + 1))
  );

  return results.filter((result) => result !== null);
};

describe("when a call fails", () => {
  test(
    `${SEEDS} seeds each leave the new directory or the one before`,
    async () => {
      let failed = 0;

      const wrong = await allSeeds(async (seed) => {
        const random = createRandom(seed);
        const before = random() < 0.9 ? OLD : {};
        const faults = failCalls(random);

        fs.rmSync(skills, { force: true, recursive: true });
        fs.mkdirSync(skills);
        write(target, before);

        let isSwapped = false;

        const running = errorOf(
          watchCalls(faults.before, async () => {
            isSwapped = await swapDirectory(target, toFiles(NEW));
          })
        );

        const left = contentsOf(target);
        const error = await running;
        failed += error === "" ? 0 : 1;

        const expected = isSwapped ? NEW : before;

        return Bun.deepEquals(left, expected)
          ? null
          : `seed ${seed}, ${faults.describe()}: "${error}" left ${JSON.stringify(left)}`;
      });

      expect(wrong).toEqual([]);
      expect(failed).toBeGreaterThan(SEEDS / 10);
    },
    SEARCH_TIMEOUT_MS
  );

  test.each(["EACCES", "EBUSY", "EPERM", "EROFS", "EXDEV"])(
    "%s on the first rename answers false and changes nothing",
    async (code) => {
      write(target, OLD);
      let isSwapped = true;

      await watchCalls(
        ({ call, file }) => {
          if (call === "renameSync" && file === target) {
            throw new CodedError(code, call);
          }
        },
        async () => {
          isSwapped = await swapDirectory(target, toFiles(NEW));
        }
      );

      expect(isSwapped).toBe(false);
      expect(files(target)).toEqual(OLD);
      expect(fs.readdirSync(skills)).toEqual(["docker-doctor"]);
    }
  );

  test.each(["EACCES", "EPERM", "EXDEV"])(
    "%s on the second rename is an error, not a reason to write another way",
    async (code) => {
      write(target, OLD);

      const error = await errorOf(
        watchCalls(
          ({ call, file }) => {
            if (call === "renameSync" && path.basename(file) === "new") {
              throw new CodedError(code, call);
            }
          },
          async () => {
            await swapDirectory(target, toFiles(NEW));
          }
        )
      );

      expect(error).toContain(code);
      expect(files(target)).toEqual(OLD);
    }
  );

  const FILE = "workflow.yml";

  test.each([
    {
      name: "a directory",
      run: async () => await swapDirectory(target, toFiles(NEW)),
    },
    {
      name: "a file",
      run: async () => await swapFile(path.join(temp, FILE), "new"),
    },
  ])(
    "a full disk is an error for $name, not a reason to write another way",
    async ({ run }) => {
      const file = path.join(temp, FILE);
      write(target, OLD);
      fs.writeFileSync(file, "old");

      const error = await errorOf(
        watchCalls(
          ({ call }) => {
            if (call === "writeFileSync") {
              throw new CodedError("ENOSPC", call);
            }
          },
          async () => {
            await run();
          }
        )
      );

      expect(error).toContain("ENOSPC");
      expect(files(target)).toEqual(OLD);
      expect(fs.readFileSync(file, "utf-8")).toBe("old");
      expect(fs.readdirSync(temp).toSorted()).toEqual(["skills", FILE]);
    }
  );

  test("says where the old files are when they cannot be put back", async () => {
    write(target, OLD);

    let isAway = false;

    const error = await errorOf(
      watchCalls(
        ({ call, file }) => {
          if (isAway) {
            throw new CodedError("EIO", call);
          }

          isAway = call === "renameSync" && file === target;
        },
        async () => {
          await swapDirectory(target, toFiles(NEW));
        }
      )
    );

    expect(files(error.split("Its old files are in ")[1] ?? "")).toEqual(OLD);
  });
});

describe("runs at once", () => {
  // A run started ahead of a call is over before that call. That is what
  // another process looks like.
  test(
    `${SEEDS} seeds of runs inside each other leave one whole copy`,
    async () => {
      const wrong = await allSeeds(async (seed) => {
        const random = createRandom(seed);
        const others: Promise<void>[] = [];
        let copies = 0;

        const startCopy = async (): Promise<void> => {
          copies += 1;
          const content = `copy ${copies}`;

          await swapDirectory(
            target,
            toFiles({ "SKILL.md": content, "a/b.md": content })
          );
        };

        fs.rmSync(skills, { force: true, recursive: true });

        const running = watchCalls(() => {
          if (random() < 0.3) {
            others.push(startCopy());
          }
        }, startCopy);

        const left = files(target);
        const beside = fs.readdirSync(skills);
        await Promise.all([running, ...others]);

        const isWhole =
          Object.keys(left).length === 2 && left["SKILL.md"] === left["a/b.md"];

        return isWhole && beside.length === 1
          ? null
          : `seed ${seed} left ${JSON.stringify(left)} and ${beside.join(", ")}`;
      });

      expect(wrong).toEqual([]);
    },
    SEARCH_TIMEOUT_MS
  );

  test("moves away a copy that came in between the two renames", async () => {
    write(target, OLD);
    let isAway = false;
    let others = 0;

    await watchCalls(
      ({ call, file }) => {
        if (isAway && others < 3) {
          others += 1;
          write(target, { "SKILL.md": `another ${others}` });
        }

        isAway = call === "renameSync" && file === target;
      },
      async () => {
        await swapDirectory(target, toFiles(NEW));
      }
    );

    expect(others).toBe(3);
    expect(files(target)).toEqual(NEW);
    expect(fs.readdirSync(skills)).toEqual(["docker-doctor"]);
  });
});

// Runs `swapDirectory` in a process of its own that raises `signal` on
// itself while the old directory is away.
const stopBetweenRenames = async (signal: string) => {
  const script = `import fs from "node:fs";
import { swapDirectory } from ${JSON.stringify(MODULE)};
const { renameSync } = fs;
fs.renameSync = (from, to) => {
  renameSync(from, to);
  if (from === ${JSON.stringify(target)}) {
    process.kill(process.pid, ${JSON.stringify(signal)});
    Bun.sleepSync(50);
  }
};
await swapDirectory(
  ${JSON.stringify(target)},
  new Map([["SKILL.md", { content: "new" }]])
);
await Bun.sleep(5000);`;

  const proc = Bun.spawn([process.execPath, "-e", script]);
  await proc.exited;

  return proc.signalCode;
};

const WORK_NAME = /-(?<time>\d{13})-(?<pid>\d+)-(?<place>[\da-f]{8})-/u;
const HOUR_MS = 60 * 60 * 1000;

// The name of a killed run, with some of its parts replaced.
const leaveBehind = (
  killed: string,
  parts: { pid?: number; place?: string; time?: number }
): string => {
  const found = WORK_NAME.exec(killed)?.groups;

  const name = killed.replace(
    WORK_NAME,
    `-${parts.time ?? found?.time}-${parts.pid ?? found?.pid}-${parts.place ?? found?.place}-`
  );

  fs.mkdirSync(path.join(skills, name, "new"), { recursive: true });

  return name;
};

describe.skipIf(process.platform === "win32")("a run that is stopped", () => {
  test.each(["SIGHUP", "SIGINT", "SIGTERM"])(
    "%s ends it after the new directory is in place",
    async (signal) => {
      write(target, OLD);

      expect(await stopBetweenRenames(signal)).toBe(signal);
      expect(files(target)).toEqual({ "SKILL.md": "new" });
      expect(fs.readdirSync(skills)).toEqual(["docker-doctor"]);
    }
  );

  test("the next run clears what SIGKILL left", async () => {
    write(target, OLD);
    expect(await stopBetweenRenames("SIGKILL")).toBe("SIGKILL");
    expect(fs.readdirSync(skills)).toHaveLength(1);

    await swapDirectory(target, toFiles(NEW));

    expect(files(target)).toEqual(NEW);
    expect(fs.readdirSync(skills)).toEqual(["docker-doctor"]);
  });

  test("clears only what no run can still be using", async () => {
    write(target, OLD);
    await stopBetweenRenames("SIGKILL");
    const [killed] = fs.readdirSync(skills);
    const container = { pid: 1, place: "0123abcd" };
    const now = Date.now();

    const kept = [
      leaveBehind(killed, { pid: process.pid }),
      leaveBehind(killed, container),
      leaveBehind(killed, { place: container.place }),
      `${killed}-copy`,
      `.docker-doctor.docker-doctor-notes`,
      `.docker-doctor.docker-doctor-99999999-x`,
      `.other${killed.slice(".docker-doctor".length)}`,
    ];

    leaveBehind(killed, { ...container, time: now - HOUR_MS });
    leaveBehind(killed, { ...container, time: now + HOUR_MS });
    leaveBehind(killed, { pid: process.pid, time: now - HOUR_MS });

    for (const name of kept) {
      fs.mkdirSync(path.join(skills, name), { recursive: true });
    }

    await swapDirectory(target, toFiles(NEW));

    expect(fs.readdirSync(skills).toSorted()).toEqual(
      [...kept, "docker-doctor"].toSorted()
    );
  });
});

describe.skipIf(!isPlainUser)("folders that are read-only", () => {
  test("answers false in a folder that is read-only", async () => {
    write(target, OLD);
    readOnly(skills);

    expect(await swapDirectory(target, toFiles(NEW))).toBe(false);
    expect(files(target)).toEqual(OLD);
  });

  test("replaces a skill with a read-only folder in it and leaves nothing", async () => {
    write(target, OLD);
    readOnly(path.join(target, "references"));

    await swapDirectory(target, toFiles(NEW));

    expect(files(target)).toEqual(NEW);
    expect(fs.readdirSync(skills)).toEqual(["docker-doctor"]);
  });
});

describe("swapFile", () => {
  test("writes through a link and keeps the mode", async () => {
    const file = path.join(temp, "real.yml");
    const link = path.join(temp, "link.yml");
    fs.writeFileSync(file, "old", { mode: 0o640 });
    fs.symlinkSync(file, link);

    await swapFile(link, "new");

    expect(fs.readFileSync(file, "utf-8")).toBe("new");
    expect(fs.statSync(file).mode % 0o1000).toBe(0o640);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  test.skipIf(!isPlainUser)("answers false for a read-only file", async () => {
    const file = path.join(temp, "workflow.yml");
    fs.writeFileSync(file, "old", { mode: 0o444 });

    expect(await swapFile(file, "new")).toBe(false);
    expect(fs.readFileSync(file, "utf-8")).toBe("old");
    expect(fs.readdirSync(temp)).toEqual(["workflow.yml"]);
  });

  const otherGroup = (process.getgroups?.() ?? []).find(
    (group) => group !== process.getgid?.()
  );

  test.skipIf(!isPlainUser || otherGroup === undefined)(
    "keeps the group",
    async () => {
      const file = path.join(temp, "workflow.yml");
      fs.writeFileSync(file, "old");
      fs.chownSync(file, fs.statSync(file).uid, otherGroup ?? 0);

      await swapFile(file, "new");

      expect(fs.readFileSync(file, "utf-8")).toBe("new");
      expect(fs.statSync(file).gid).toBe(otherGroup ?? 0);
    }
  );

  test("answers false for a file whose owner it may not set", async () => {
    const file = path.join(temp, "workflow.yml");
    fs.writeFileSync(file, "old");
    // Stands in for a file of another person that the group may write.
    const theirs = fs.statSync(file);
    theirs.uid += 1;
    const stat = spyOn(fs, "statSync").mockReturnValueOnce(theirs);

    const chown = spyOn(fs, "chownSync").mockImplementation(() => {
      throw new CodedError("EPERM", "chownSync");
    });

    const isSwapped = await swapFile(file, "new");
    expect(chown).toHaveBeenCalledTimes(1);
    chown.mockRestore();
    stat.mockRestore();

    expect(isSwapped).toBe(false);
    expect(fs.readFileSync(file, "utf-8")).toBe("old");
    expect(fs.readdirSync(temp)).toEqual(["workflow.yml"]);
  });
});

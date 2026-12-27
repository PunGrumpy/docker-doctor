import { randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

const hasCode = (value: unknown): value is { code: string } =>
  typeof value === "object" &&
  value !== null &&
  "code" in value &&
  typeof value.code === "string";

// What a rename onto a directory that is in the way fails with.
const TAKEN = new Set(["EEXIST", "ENOTDIR", "ENOTEMPTY"]);

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error: unknown) {
    // EPERM is a process of somebody else.
    return hasCode(error) && error.code === "EPERM";
  }
};

const LEADING_DOT = /^\./u;

// The name says which process works there, so a later run can tell what a
// killed one left behind.
const workPrefix = (target: string): string =>
  `.${path.basename(target).replace(LEADING_DOT, "")}.docker-doctor-`;

const createWorkDirectory = async (target: string): Promise<string> => {
  const parent = path.dirname(target);
  const prefix = workPrefix(target);
  await fs.mkdir(parent, { recursive: true });

  const names = await fs.readdir(parent);

  const leftBehind = names.filter(
    (name) =>
      name.startsWith(prefix) &&
      !isRunning(Number(name.slice(prefix.length).split("-", 1)[0]))
  );

  await Promise.all(
    leftBehind.map(async (name) => {
      await fs.rm(path.join(parent, name), { force: true, recursive: true });
    })
  );

  const work = path.join(parent, `${prefix}${process.pid}-${randomUUID()}`);
  await fs.mkdir(work);

  return work;
};

const MAX_SWAPS = 100;

// Renames without a pause in between, so no signal handler runs while the
// target is away. Another run can put its own copy there first. Its copy is
// then moved away too, and the last run wins.
const swapIn = (fresh: string, target: string, work: string): void => {
  for (let swap = 1; swap <= MAX_SWAPS; swap += 1) {
    try {
      renameSync(target, path.join(work, `old-${swap}`));
    } catch (error: unknown) {
      if (!(hasCode(error) && error.code === "ENOENT")) {
        throw error;
      }
    }

    try {
      renameSync(fresh, target);

      return;
    } catch (error: unknown) {
      if (swap === MAX_SWAPS || !(hasCode(error) && TAKEN.has(error.code))) {
        throw error;
      }
    }
  }
};

/**
 * Replaces the directory `target` with what `fill` writes. The new directory
 * is complete before it takes the place of the old one, so a run that stops
 * or fails half way leaves the old one.
 */
export const replaceDirectory = async (
  target: string,
  fill: (directory: string) => Promise<void>
): Promise<void> => {
  const work = await createWorkDirectory(target);

  try {
    const fresh = path.join(work, "new");
    await fs.mkdir(fresh);
    await fill(fresh);
    swapIn(fresh, target, work);
  } finally {
    await fs.rm(work, { force: true, recursive: true });
  }
};

/**
 * Writes `content` to the file `target`, following a link. The old content
 * stays until the new file is on the disk.
 */
export const replaceFile = async (
  target: string,
  content: string
): Promise<void> => {
  let file = target;
  let mode: number | undefined;

  try {
    file = await fs.realpath(target);
    ({ mode } = await fs.stat(file));
  } catch (error: unknown) {
    if (!(hasCode(error) && error.code === "ENOENT")) {
      throw error;
    }
  }

  const work = await createWorkDirectory(file);

  try {
    const fresh = path.join(work, "new");
    await fs.writeFile(fresh, content, { flush: true });

    if (mode !== undefined) {
      await fs.chmod(fresh, mode);
    }

    await fs.rename(fresh, file);
  } finally {
    await fs.rm(work, { force: true, recursive: true });
  }
};

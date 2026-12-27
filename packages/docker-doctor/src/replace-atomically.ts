import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import { sanitizeTerminalLine } from "./agents/sanitize";

export interface NewFile {
  content: string | Uint8Array;
  // Defaults to what the umask leaves.
  mode?: number;
}

/** File contents by their path from the directory. */
export type NewFiles = ReadonlyMap<string, NewFile>;

interface CodedError {
  code: string;
}

const hasCode = (value: unknown): value is CodedError =>
  typeof value === "object" &&
  value !== null &&
  "code" in value &&
  typeof value.code === "string";

const exists = (file: string): boolean =>
  fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;

// A rename onto a directory that is in the way.
const TAKEN = new Set(["EEXIST", "ENOTDIR", "ENOTEMPTY"]);

// The place does not allow a swap, whatever is written there. EXDEV is a
// folder from a lower image layer in a container, EBUSY a mount, and EACCES
// and EROFS a parent folder that is read-only. A full disk is not one of them.
const NO_SWAP = new Set(["EACCES", "EBUSY", "EPERM", "EROFS", "EXDEV"]);

// Whether the place allowed `step`. Any other failure is thrown.
const isAllowed = (step: () => void): boolean => {
  try {
    step();

    return true;
  } catch (error: unknown) {
    if (hasCode(error) && NO_SWAP.has(error.code)) {
      return false;
    }

    throw error;
  }
};

const processNamespace = (): string => {
  try {
    return fs.readlinkSync("/proc/self/ns/pid");
  } catch {
    return "";
  }
};

// A process id only means something where it was given out. Two containers can
// share a folder and both be process 1.
const PLACE = createHash("sha256")
  .update(`${os.hostname()} ${processNamespace()}`)
  .digest("hex")
  .slice(0, 8);

const LEADING_DOT = /^\./u;

const workPrefix = (target: string): string =>
  `.${path.basename(target).replace(LEADING_DOT, "")}.docker-doctor-`;

const WORK_NAME =
  /\.docker-doctor-(?<time>\d{13})-(?<pid>\d+)-(?<place>[\da-f]{8})-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u;

const workPath = (target: string): string =>
  path.join(
    path.dirname(target),
    `${workPrefix(target)}${Date.now()}-${process.pid}-${PLACE}-${randomUUID()}`
  );

// A write takes milliseconds, so nothing this old is still in use.
const STALE_AFTER_MS = 10 * 60 * 1000;

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error: unknown) {
    return !(hasCode(error) && error.code === "ESRCH");
  }
};

type WorkState = "in use" | "not ours" | "stale";

const workState = (name: string): WorkState => {
  const { pid, place, time } = WORK_NAME.exec(name)?.groups ?? {};

  if (time === undefined) {
    return "not ours";
  }

  // The clock can have been set back since.
  const isOld = Math.abs(Date.now() - Number(time)) > STALE_AFTER_MS;

  return isOld || (place === PLACE && !isRunning(Number(pid)))
    ? "stale"
    : "in use";
};

const makeWritable = (file: string): void => {
  if (fs.lstatSync(file).isDirectory()) {
    fs.chmodSync(file, 0o700);

    for (const name of fs.readdirSync(file)) {
      makeWritable(path.join(file, name));
    }
  }
};

const remove = (file: string): boolean => {
  try {
    fs.rmSync(file, { force: true, recursive: true });

    return true;
  } catch {
    // A read-only folder keeps its files until it is made writable.
  }

  try {
    makeWritable(file);
    fs.rmSync(file, { force: true, recursive: true });
  } catch {
    // Still there.
  }

  return !exists(file);
};

// The write itself worked, so what is left over is only worth a warning.
const removeWork = (file: string): void => {
  if (!remove(file)) {
    console.error(
      `Warning: could not remove ${sanitizeTerminalLine(file)}. It is a leftover copy that you can delete.`
    );
  }
};

const clearLeftovers = (target: string): void => {
  const parent = path.dirname(target);
  const prefix = workPrefix(target);
  let names: string[] = [];

  try {
    names = fs.readdirSync(parent);
  } catch {
    // A folder that cannot be listed can still be written to.
  }

  for (const name of names) {
    if (name.startsWith(prefix) && workState(name) === "stale") {
      removeWork(path.join(parent, name));
    }
  }
};

/** Every file in `directory` and the folders in it. Links are left out. */
export const readFiles = (directory: string): NewFiles => {
  const files = new Map<string, NewFile>();

  for (const entry of fs.readdirSync(directory, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isFile()) {
      const file = path.join(entry.parentPath, entry.name);

      files.set(path.relative(directory, file), {
        content: fs.readFileSync(file),
        mode: fs.statSync(file).mode % 0o1000,
      });
    }
  }

  return files;
};

const writeFiles = (directory: string, files: NewFiles): void => {
  for (const [name, { content, mode }] of files) {
    const file = path.join(directory, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);

    if (mode !== undefined) {
      fs.chmodSync(file, mode);
    }
  }
};

// The old copy is neither replaced nor back in its place.
class StrandedError extends Error {
  override readonly name = "StrandedError";

  constructor(cause: unknown, target: string, moved: string) {
    super(
      `${cause instanceof Error ? cause.message : String(cause)}. ${target} could not be put back. Its old files are in ${moved}`,
      { cause }
    );
  }
}

const moveAway = (target: string, moved: string): void => {
  try {
    fs.renameSync(target, moved);
  } catch (error: unknown) {
    if (!(hasCode(error) && error.code === "ENOENT")) {
      throw error;
    }
  }
};

const putBack = (moved: string, target: string): boolean => {
  // Without an old copy there is nothing to lose, and another run may have
  // put its own copy there.
  if (!exists(moved) || exists(target)) {
    return true;
  }

  try {
    fs.renameSync(moved, target);

    return true;
  } catch {
    // A copy can still work.
  }

  try {
    writeFiles(target, readFiles(moved));

    return true;
  } catch {
    remove(target);

    return false;
  }
};

const MAX_SWAPS = 100;

const oldCopy = (work: string, swap: number): string =>
  path.join(work, `old-${swap}`);

// Puts `fresh` where the old copy was moved away from. Another run can put its
// own copy there first. Its copy is then moved away too, and the last run wins.
const moveIn = (fresh: string, target: string, work: string): void => {
  for (let swap = 1; swap <= MAX_SWAPS; swap += 1) {
    try {
      fs.renameSync(fresh, target);

      return;
    } catch (error: unknown) {
      const moved = oldCopy(work, swap);

      if (!putBack(moved, target)) {
        throw new StrandedError(error, target, moved);
      }

      if (swap === MAX_SWAPS || !(hasCode(error) && TAKEN.has(error.code))) {
        throw error;
      }
    }

    moveAway(target, oldCopy(work, swap + 1));
  }
};

const SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;

let holders = 0;
let held: NodeJS.Signals | null = null;

const hold = (signal: NodeJS.Signals): void => {
  held = signal;
};

// `work` does not pause, so a signal that arrives meanwhile is seen after it.
// It then ends the process as it would have, unless a handler of the caller
// did.
const holdSignals = async <T>(work: () => T): Promise<T> => {
  if (holders === 0) {
    for (const signal of SIGNALS) {
      process.on(signal, hold);
    }
  }

  holders += 1;

  try {
    return work();
  } finally {
    // The first turn can start after the event loop looked for signals.
    await nextTurn();
    await nextTurn();
    holders -= 1;

    if (holders === 0) {
      for (const signal of SIGNALS) {
        process.off(signal, hold);
      }

      if (held !== null && process.listenerCount(held) === 0) {
        process.kill(process.pid, held);
      }

      held = null;
    }
  }
};

/**
 * Replaces the directory `target` with `files` by two renames. The new
 * directory is complete before the first, so a failure leaves the old one or
 * the new one, never a mix.
 *
 * Returns false, with nothing changed, where the place does not allow the
 * first rename. The caller then writes the files its own way.
 */
export const swapDirectory = async (
  target: string,
  files: NewFiles
): Promise<boolean> =>
  await holdSignals(() => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const work = workPath(target);
    let isStranded = false;

    if (
      !isAllowed(() => {
        fs.mkdirSync(work);
      })
    ) {
      return false;
    }

    try {
      const fresh = path.join(work, "new");
      writeFiles(fresh, files);

      if (
        !isAllowed(() => {
          moveAway(target, oldCopy(work, 1));
        })
      ) {
        return false;
      }

      moveIn(fresh, target, work);
    } catch (error: unknown) {
      isStranded = error instanceof StrandedError;
      throw error;
    } finally {
      if (!isStranded) {
        removeWork(work);
      }
    }

    clearLeftovers(target);

    return true;
  });

/**
 * Writes `content` to the file `target`, following a link, by one rename. A
 * failure leaves the old content. The mode, owner and group stay.
 *
 * Returns false, with nothing changed, where the place does not allow that,
 * also for a file this process may not write.
 */
export const swapFile = async (
  target: string,
  content: string
): Promise<boolean> =>
  await holdSignals(() => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const file = exists(target) ? fs.realpathSync(target) : target;
    const old = fs.statSync(file, { throwIfNoEntry: false });
    const staged = workPath(file);

    const isSwapped = isAllowed(() => {
      try {
        if (old) {
          // A rename would also replace a file that is read-only.
          fs.closeSync(fs.openSync(file, fs.constants.O_WRONLY));
        }

        fs.writeFileSync(staged, content, { flush: true });

        if (old) {
          const { gid, uid } = fs.statSync(staged);

          if (gid !== old.gid || uid !== old.uid) {
            fs.chownSync(staged, old.uid, old.gid);
          }

          fs.chmodSync(staged, old.mode % 0o1000);
        }

        fs.renameSync(staged, file);
      } finally {
        removeWork(staged);
      }
    });

    if (isSwapped) {
      clearLeftovers(file);
    }

    return isSwapped;
  });

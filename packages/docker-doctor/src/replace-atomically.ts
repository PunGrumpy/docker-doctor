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

// The place does not let a copy take over by rename, but may let the files be
// written. EXDEV is a folder from a lower image layer in a container, EBUSY a
// mount. EPERM is a file somebody else owns or, on Windows, has open.
const NO_SWAP = new Set(["EACCES", "EBUSY", "EPERM", "EROFS", "EXDEV"]);

const cannotSwap = (error: unknown): error is CodedError =>
  hasCode(error) && NO_SWAP.has(error.code);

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

// The old copy is neither replaced nor back in its place.
class HalfDoneError extends Error {
  override readonly name = "HalfDoneError";

  constructor(cause: unknown, message: string) {
    super(
      `${cause instanceof Error ? cause.message : String(cause)}. ${message}`,
      { cause }
    );
  }
}

// Cuts the file only once the new content is in it, so the old content still
// fits when the disk is full. `writeFileSync` with `r+` does not promise that:
// Bun 1.3 cuts the file at the end of what it wrote.
const writeInto = (file: string, content: string | Uint8Array): void => {
  const bytes = Buffer.from(content);
  const opened = fs.openSync(file, "r+");

  try {
    let written = 0;

    while (written < bytes.length) {
      written += fs.writeSync(opened, bytes, written);
    }

    fs.ftruncateSync(opened, bytes.length);
  } finally {
    fs.closeSync(opened);
  }
};

const overwrite = (file: string, content: string | Uint8Array): void => {
  if (!fs.existsSync(file)) {
    try {
      fs.writeFileSync(file, content);
    } catch (error: unknown) {
      fs.rmSync(file, { force: true });
      throw error;
    }

    return;
  }

  const old = fs.readFileSync(file);

  try {
    writeInto(file, content);
  } catch (error: unknown) {
    try {
      writeInto(file, old);
    } catch {
      throw new HalfDoneError(
        error,
        `${file} is only partly written. Run the command again.`
      );
    }

    throw error;
  }
};

interface Owner {
  gid: number;
  uid: number;
}

interface StagedFile {
  commit: () => void;
  discard: () => void;
}

// Writes the new file beside the old one, for `commit` to put in place.
const stageFile = (file: string, next: NewFile, owner?: Owner): StagedFile => {
  const staged = workPath(file);

  const discard = (): void => {
    removeWork(staged);
  };

  const overwriteInstead = (): void => {
    overwrite(file, next.content);
  };

  try {
    fs.writeFileSync(staged, next.content, { flush: true });

    if (owner) {
      const { gid, uid } = fs.statSync(staged);

      // Fails for an owner this process may not set. Writing into the old
      // file keeps it.
      if (gid !== owner.gid || uid !== owner.uid) {
        fs.chownSync(staged, owner.uid, owner.gid);
      }
    }

    if (next.mode !== undefined) {
      fs.chmodSync(staged, next.mode);
    }
  } catch (error: unknown) {
    discard();

    if (cannotSwap(error)) {
      return { commit: overwriteInstead, discard };
    }

    throw error;
  }

  return {
    commit: () => {
      try {
        fs.renameSync(staged, file);
      } catch (error: unknown) {
        if (!cannotSwap(error)) {
          throw error;
        }

        overwriteInstead();
      }
    },
    discard,
  };
};

const writeOne = (file: string, next: NewFile, owner?: Owner): void => {
  const staged = stageFile(file, next, owner);

  try {
    staged.commit();
  } finally {
    staged.discard();
  }
};

// Remembers the file as it is now. The returned function puts that back.
const rememberFile = (file: string): (() => void) => {
  if (!fs.existsSync(file)) {
    return () => {
      fs.rmSync(file, { force: true });
    };
  }

  const old = {
    content: fs.readFileSync(file),
    mode: fs.statSync(file).mode % 0o1000,
  };

  return () => {
    try {
      writeOne(file, old);
    } catch {
      overwrite(file, old.content);
    }
  };
};

const removeOthers = (
  directory: string,
  wanted: ReadonlySet<string>,
  from = ""
): void => {
  for (const entry of fs.readdirSync(path.join(directory, from), {
    withFileTypes: true,
  })) {
    const name = path.join(from, entry.name);

    if (!wanted.has(name)) {
      // Another run can be working in here.
      if (workState(entry.name) !== "in use") {
        remove(path.join(directory, name));
      }
    } else if (entry.isDirectory()) {
      removeOthers(directory, wanted, name);
    }
  }
};

const withParents = (name: string): string[] =>
  name === "." ? [] : [name, ...withParents(path.dirname(name))];

// Only for a directory that cannot be swapped. This promises no more than a
// plain copy does: a failure or a kill can leave old and new files mixed, and
// a file cut short where nothing can be written beside it. Staging the files
// and putting the old ones back only makes that rare.
const updateInPlace = (target: string, files: NewFiles): void => {
  const wasThere = exists(target);
  const staged: { file: string; next: StagedFile }[] = [];
  const undo: (() => void)[] = [];

  try {
    for (const [name, next] of files) {
      const file = path.join(target, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      staged.push({ file, next: stageFile(file, next) });
    }

    for (const { file, next } of staged) {
      undo.push(rememberFile(file));
      next.commit();
    }
  } catch (error: unknown) {
    let isMixed = false;

    for (const step of undo) {
      try {
        step();
      } catch {
        isMixed = true;
      }
    }

    if (!wasThere) {
      remove(target);
    }

    const cause = error instanceof HalfDoneError ? error.cause : error;

    throw isMixed && wasThere
      ? new HalfDoneError(
          cause,
          `${target} now has old and new files. Run the command again.`
        )
      : cause;
  } finally {
    for (const { next } of staged) {
      next.discard();
    }
  }

  // What a link points at belongs to somebody else.
  if (!fs.lstatSync(target).isSymbolicLink()) {
    try {
      removeOthers(target, new Set([...files.keys()].flatMap(withParents)));
    } catch {
      // The new files are in place, so an old one beside them can stay.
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

// Another run can put its own copy there between the two renames. Its copy is
// then moved away too, and the last run wins.
const swapIn = (fresh: string, target: string, work: string): void => {
  for (let swap = 1; swap <= MAX_SWAPS; swap += 1) {
    const moved = path.join(work, `old-${swap}`);

    try {
      fs.renameSync(target, moved);
    } catch (error: unknown) {
      if (!(hasCode(error) && error.code === "ENOENT")) {
        throw error;
      }
    }

    try {
      fs.renameSync(fresh, target);

      return;
    } catch (error: unknown) {
      if (!putBack(moved, target)) {
        throw new HalfDoneError(
          error,
          `${target} could not be put back. Its old files are in ${moved}`
        );
      }

      if (swap === MAX_SWAPS || !(hasCode(error) && TAKEN.has(error.code))) {
        throw error;
      }
    }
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
const holdSignals = async (work: () => void): Promise<void> => {
  if (holders === 0) {
    for (const signal of SIGNALS) {
      process.on(signal, hold);
    }
  }

  holders += 1;

  try {
    work();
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
 * Replaces the directory `target` with `files`. The new directory is complete
 * before it takes the place of the old one, so a failure leaves one whole
 * copy. Only where a directory cannot be renamed are its files replaced one by
 * one, and there a failure can leave a mix. A full disk is never a reason to.
 */
export const replaceDirectory = async (
  target: string,
  files: NewFiles
): Promise<void> => {
  await holdSignals(() => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const work = workPath(target);
    let keepWork = false;

    try {
      const fresh = path.join(work, "new");
      fs.mkdirSync(work);
      writeFiles(fresh, files);
      swapIn(fresh, target, work);
    } catch (error: unknown) {
      keepWork = error instanceof HalfDoneError;

      if (!cannotSwap(error)) {
        throw error;
      }

      updateInPlace(target, files);
    } finally {
      if (!keepWork) {
        removeWork(work);
      }
    }

    clearLeftovers(target);
  });
};

/**
 * Writes `content` to the file `target`, following a link. The old content
 * stays until the new file is on the disk. Fails, like a plain write, for a
 * file this process may not write.
 */
export const replaceFile = async (
  target: string,
  content: string
): Promise<void> => {
  await holdSignals(() => {
    if (exists(target)) {
      const file = fs.realpathSync(target);
      const opened = fs.openSync(file, "r+");
      const { gid, mode, uid } = fs.fstatSync(opened);
      fs.closeSync(opened);
      writeOne(file, { content, mode: mode % 0o1000 }, { gid, uid });
      clearLeftovers(file);
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      writeOne(target, { content });
      clearLeftovers(target);
    }
  });
};

import { spawnSync } from "node:child_process";
import type {
  SpawnOptions,
  SpawnSyncOptionsWithStringEncoding,
} from "node:child_process";
import fs from "node:fs";

/** Runs `stty` on the terminal. Gives what it prints, or null if it fails. */
export type RunStty = (
  args: readonly string[],
  // Leave it to the kernel to stop the call when a shell has the terminal by
  // now. It then finishes once the command goes on.
  mayBeStopped: boolean
) => string | null;

// Says nothing of `isig`, so the signals stay on or off, as they were found.
const KEYS_ONE_BY_ONE = [
  "-icanon",
  "-echo",
  "-iexten",
  "-icrnl",
  "-ixon",
  "min",
  "1",
  "time",
  "0",
];

// Never from PATH, where `npm run` puts the programs of the scanned project.
const STTY_FILES = ["/usr/bin/stty", "/bin/stty"];

const STTY_MS = 500;

export const runStty: RunStty = (args, mayBeStopped) => {
  const stty = STTY_FILES.find((file) => fs.existsSync(file));

  if (stty === undefined) {
    return null;
  }

  const options: Pick<SpawnOptions, "detached"> &
    SpawnSyncOptionsWithStringEncoding = {
    // In a session of its own no key of the terminal ends it half way. Node
    // takes this option here as well, but its types do not say so.
    detached: !mayBeStopped,
    encoding: "utf-8",
    killSignal: "SIGKILL",
    // Its stdin is the stdout of this process, which is the same terminal. Node
    // makes what a child inherits wait in a read, and then this process would
    // as well.
    stdio: [1, "pipe", "ignore"],
    timeout: STTY_MS,
  };

  const { status, stdout } = spawnSync(stty, args, options);

  return status === 0 ? stdout : null;
};

/**
 * The mode of the terminal while the CLI holds it: each key arrives on its own
 * and is not shown.
 *
 * Raw mode of Node also stops the terminal from sending the signals of Ctrl-C,
 * Ctrl-Z and Ctrl-\, so `stty` sets the mode instead. Without `stty`, or where
 * the terminal sends no signals, those keys arrive as text.
 */
export class TerminalMode {
  readonly #setRawMode: (isRaw: boolean) => void;
  readonly #stty: RunStty;
  #canSignal: boolean;
  // What `stty` needs to put the terminal back, or null in raw mode of Node.
  #found: string | null = null;
  // Raw mode of Node was entered from a mode that could not be set back.
  #isLost = false;

  constructor(
    setRawMode: (isRaw: boolean) => void,
    stty: RunStty,
    canSignal: boolean
  ) {
    this.#setRawMode = setRawMode;
    this.#stty = stty;
    this.#canSignal = canSignal;
  }

  hold(): void {
    if (this.#canSignal) {
      this.#found ??= this.#stty(["-g"], false)?.trim() ?? null;

      if (this.#found !== null && this.#stty(KEYS_ONE_BY_ONE, false) !== null) {
        return;
      }

      this.#isLost = !this.release();
      this.#found = null;
      this.#canSignal = false;
    }

    // Node skips a mode it believes is set, and another program may have
    // changed it since.
    this.#setRawMode(false);
    this.#setRawMode(true);
  }

  /** Says whether the terminal is as it was found. */
  release(mayBeStopped = false): boolean {
    if (this.#found === null) {
      this.#setRawMode(false);

      return !this.#isLost;
    }

    const found = [this.#found];

    if (this.#stty(found, mayBeStopped) !== null) {
      return true;
    }

    // It worked before, so the machine may be slow. Node cannot help, because
    // it does not know the mode that `stty` found.
    return this.#stty(found, mayBeStopped) !== null;
  }
}

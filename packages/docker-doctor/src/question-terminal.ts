import { randomInt } from "node:crypto";
import {
  setTimeout as sleep,
  setImmediate as nextTurn,
} from "node:timers/promises";

import { isInForeground } from "./foreground";
import { PromptClosedError } from "./prompt-closed-error";
import {
  ASK_CURSOR_POSITION,
  cursorTo,
  MARK_PASTES,
  RESTORE_CURSOR,
  SAVE_CURSOR,
  SHOW_CURSOR,
  STOP_MARKING_PASTES,
} from "./terminal-control";
import {
  CELLS_THAT_LOOK_LIKE_KEYS,
  createReadParser,
  isCharacter,
  keyOf,
  leavesLineOpen,
} from "./terminal-reads";
import type { CursorPosition, TerminalRead } from "./terminal-reads";

type Listener = (chunk: Buffer | string) => void;

export interface TerminalInput {
  destroyed?: boolean;
  isTTY?: boolean;
  on: (event: string, listener: Listener) => void;
  pause: () => void;
  readableEnded?: boolean;
  removeListener: (event: string, listener: Listener) => void;
  resume: () => void;
  setRawMode?: (mode: boolean) => void;
}

export interface TerminalOutput {
  columns?: number;
  rows?: number;
  write: (chunk: string) => void;
}

// The parts of `process` that the terminal needs.
export interface TerminalHost {
  exit: (code: number) => void;
  // Windows cannot stop a process and go on with it later.
  readonly hasJobControl: boolean;
  // Whether it may use the terminal. The system stops it if it does and may
  // not.
  readonly isInForeground: () => boolean;
  kill: (pid: number, signal: NodeJS.Signals) => void;
  on: (event: string, listener: () => void) => void;
  readonly pid: number;
  // A command that is stopped is not told that the window changes.
  readonly refreshSize: () => void;
  removeListener: (event: string, listener: () => void) => void;
}

export interface TerminalIO {
  readonly host: TerminalHost;
  readonly input: TerminalInput;
  readonly output: TerminalOutput;
  // A whole number from 0 up to `limit` that nobody can guess.
  readonly randomBelow: (limit: number) => number;
  readonly wait: (milliseconds: number) => Promise<void>;
}

/**
 * What a key did. A changed choice is drawn again. A refused key was no answer
 * to this question.
 */
export type KeyResult = "changed" | "ignored" | "refused";

export interface OpenQuestion {
  // Gives the text that puts the question on screen.
  readonly draw: (notice: string | null) => string;
  // Says which keys answer.
  readonly hint: string;
  // Enter would now set nothing off.
  readonly isSafe: () => boolean;
  readonly onKey: (key: string) => KeyResult;
  // Goes to the choice that sets nothing off.
  readonly playSafe: () => void;
  // Gives the text that draws over what `draw` put there.
  readonly redraw: (notice: string | null) => string;
  // Every key has to wait until the terminal has shown what the one before it
  // did, not only Enter.
  readonly takesTurns: boolean;
}

type KeySignal = "SIGINT" | "SIGQUIT" | "SIGTSTP";

interface CurrentQuestion {
  // Enter was pressed. It counts once the terminal has answered this query and
  // sent nothing in between, because a paste would have gone on.
  confirmAfter: number | null;
  readonly close: (error: PromptClosedError) => void;
  readonly end: () => void;
  notice: string | null;
  // Keys count once the terminal has answered this query.
  openAfter: number;
  readonly question: OpenQuestion;
}

const TOO_EARLY =
  "Keys that came too early were dropped. Press Enter once your choice is marked.";

const PASTED = "Pasted text was dropped. Press one key at a time.";

const SEVERAL =
  "Several keys came at once and were dropped. Press one at a time.";

const LINE_OPEN = "That is no answer. Press Backspace, then try again.";

const NO_REPLY = "The terminal did not answer, so no question was asked.";

const WRONG_REPLY =
  "A reply from the terminal was wrong, so no more questions are asked.";

const NOTHING_TYPED: TerminalRead = {
  continuesEscape: false,
  pasted: false,
  replies: [],
  typed: "",
  typedBeforeAnswer: false,
};

// For the first reply, and for the last ones before the shell gets the terminal
// back. So a line that is fast enough to get a question leaves nothing behind.
const REPLY_MS = 3000;

const INTERRUPT = "\u0003";
const QUIT = "\u001C";
const SUSPEND = "\u001A";

const INTERRUPTED_EXIT_CODE = 130;

const FALLBACK_COLUMNS = 80;
const FALLBACK_ROWS = 24;

// It takes more guesses than this to forge what answers one `#ask`.
const GUESSES = 2_000_000;

export const columnsOf = (output: TerminalOutput): number =>
  output.columns === undefined || output.columns < 1
    ? FALLBACK_COLUMNS
    : output.columns;

const rowsOf = (output: TerminalOutput): number =>
  output.rows === undefined || output.rows < 1 ? FALLBACK_ROWS : output.rows;

interface Query extends CursorPosition {
  // The `#ask` it belongs to, when it is the last query of it.
  readonly completes: number | null;
  // The shell had the terminal since, and may have got the reply.
  readonly mayBeLost: boolean;
}

const isAt = (query: CursorPosition, reply: CursorPosition): boolean =>
  query.row === reply.row && query.column === reply.column;

const PROCESS_IO: TerminalIO = {
  host: {
    exit: (code) => process.exit(code),
    hasJobControl: process.platform !== "win32",
    isInForeground,
    kill: (pid, signal) => {
      process.kill(pid, signal);
    },
    on: (event, listener) => {
      process.on(event, listener);
    },
    pid: process.pid,
    refreshSize: () => {
      process.emit("SIGWINCH", "SIGWINCH");
    },
    removeListener: (event, listener) => {
      process.removeListener(event, listener);
    },
  },
  input: process.stdin,
  output: process.stdout,
  randomBelow: (limit) => randomInt(limit),
  wait: async (milliseconds) => {
    await sleep(milliseconds, undefined, { ref: false });
    // On a busy machine the timer can end before the input was read once.
    await nextTurn();
  },
};

const hasEnded = (input: TerminalInput): boolean =>
  input.readableEnded === true || input.destroyed === true;

/**
 * Holds the terminal from the start of a command until it exits, so that every
 * question knows what came before it.
 *
 * After it draws a question it asks the terminal where the cursor is. The
 * terminal answers in order, so everything up to that answer was sent before
 * the question was on screen, however late it is read. All of that is thrown
 * away. The same holds for Enter: it counts only when the terminal got it
 * after it showed the choice that Enter confirms.
 *
 * Input can hold text that looks like an answer. So the cursor is put in
 * places drawn at random first, and one wrong answer ends the questions.
 */
export class QuestionTerminal {
  readonly output: TerminalOutput;

  readonly #io: TerminalIO;
  #reads = createReadParser();
  #current: CurrentQuestion | null = null;
  // Why something was thrown away since the last answer. The rest of it may
  // still come, so the next question starts from the choice that sets nothing
  // off.
  #dropped: string | null = null;
  // Set once no question can be answered any more.
  #ending: PromptClosedError | null = null;
  // Nothing comes from the terminal any more.
  #isGone = false;
  // It did not answer the last query in the time it had.
  #isSilent = false;
  // The command exits once the last replies are read.
  #isLeaving = false;
  // From when Ctrl-Z is pressed until the command goes on again.
  #stopped: ReturnType<typeof Promise.withResolvers<null>> | null = null;
  // The line that is being typed cannot be an answer any more.
  #lineOpen = false;
  // The queries the terminal has not answered yet, oldest first.
  #waiting: Query[] = [];
  #lastAsked = 0;
  #answered = 0;
  #isHeld = false;
  // The question is on screen again before SIGCONT is handled.
  #isBack = false;
  #holdsEscape = false;
  #heard = Promise.withResolvers<null>();

  constructor(io: TerminalIO = PROCESS_IO) {
    this.#io = io;
    this.output = io.output;

    for (const [event, listener] of this.#hostListeners) {
      io.host.on(event, listener);
    }

    io.input.on("data", this.#read);

    for (const event of ["close", "end", "error"]) {
      io.input.on(event, this.#endInput);
    }

    if (hasEnded(io.input)) {
      this.#endInput();
    }

    this.#hold();
    io.input.resume();
    this.#ask();
  }

  /**
   * Resolves once the question is answered or declined, and rejects with
   * PromptClosedError when nobody can answer it any more.
   */
  async open(question: OpenQuestion): Promise<void> {
    await this.#waitUntil(
      () => this.#ending !== null || this.#answered > 0,
      REPLY_MS
    );

    if (this.#ending === null && this.#answered === 0) {
      this.#isSilent = true;
      this.#end(new PromptClosedError(NO_REPLY));
    }

    await this.goOn();

    if (this.#ending !== null) {
      throw this.#ending;
    }

    const { promise, reject, resolve } = Promise.withResolvers<null>();

    const notice = this.#dropped;

    if (notice !== null) {
      question.playSafe();
    }

    this.#current = {
      close: reject,
      confirmAfter: null,
      end: () => {
        resolve(null);
      },
      notice,
      openAfter: this.#lastAsked + 1,
      question,
    };

    this.#ask(question.draw(notice));
    await promise;
  }

  /**
   * Never resolves once the command is about to exit, so that it prints and
   * asks nothing more while the last replies are read. After Ctrl-Z it resolves
   * when the command goes on.
   */
  async goOn(): Promise<void> {
    await this.#stopped?.promise;

    if (this.#isLeaving) {
      await Promise.withResolvers<null>().promise;
    }
  }

  /** Gives the terminal back, as it was found. */
  async close(): Promise<void> {
    await this.goOn();
    await this.#readReplies();

    // Ctrl-C or Ctrl-Z came meanwhile, and it asks again after Ctrl-Z.
    if (this.#isLeaving || this.#stopped !== null || !this.#hasReplies()) {
      await this.close();

      return;
    }

    this.#letGo();
    this.#io.input.pause();
    this.#io.input.removeListener("data", this.#read);

    for (const event of ["close", "end", "error"]) {
      this.#io.input.removeListener(event, this.#endInput);
    }

    for (const [event, listener] of this.#hostListeners) {
      this.#io.host.removeListener(event, listener);
    }
  }

  /** Exits once the last replies are read. */
  async exit(code: number): Promise<void> {
    this.#isLeaving = true;
    await this.#readReplies();
    this.#io.host.exit(code);
  }

  readonly #letGo = (): void => {
    if (!this.#isHeld) {
      return;
    }

    this.#isHeld = false;
    this.#io.input.setRawMode?.(false);
    this.#io.output.write(`${STOP_MARKING_PASTES}${SHOW_CURSOR}`);
  };

  #hold(): void {
    // Node skips a mode it believes is set, and another program may have
    // changed it since.
    this.#io.input.setRawMode?.(false);
    this.#io.input.setRawMode?.(true);
    this.#isHeld = true;
  }

  // One place out of a few thousand is easy to hit by chance, so it asks more
  // than once. Restoring the cursor leaves the screen as it was. `drawn` goes
  // out in the same write, so nobody can answer what they see before the
  // terminal has the query.
  #ask(drawn = ""): void {
    const columns = columnsOf(this.#io.output);

    const places =
      rowsOf(this.#io.output) * columns - CELLS_THAT_LOOK_LIKE_KEYS;

    this.#lastAsked += 1;
    this.#isSilent = false;

    if (places < 2) {
      this.#io.output.write(drawn);

      return;
    }

    const count = Math.floor(Math.log(GUESSES) / Math.log(places)) + 1;

    const queries = Array.from({ length: count }, (_, i): Query => {
      const place = CELLS_THAT_LOOK_LIKE_KEYS + this.#io.randomBelow(places);

      return {
        column: (place % columns) + 1,
        completes: i === count - 1 ? this.#lastAsked : null,
        mayBeLost: false,
        row: Math.floor(place / columns) + 1,
      };
    });

    this.#waiting.push(...queries);

    const text = queries
      .map(
        ({ column, row }) => `${cursorTo(row, column)}${ASK_CURSOR_POSITION}`
      )
      .join("");

    this.#io.output.write(
      `${drawn}${MARK_PASTES}${SAVE_CURSOR}${text}${RESTORE_CURSOR}`
    );
  }

  // Returns false for a reply that the terminal cannot have sent.
  #takeReply(reply: CursorPosition): boolean {
    const at = this.#waiting.findIndex((query) => isAt(query, reply));
    const query = this.#waiting[at];

    if (
      query === undefined ||
      this.#waiting.slice(0, at).some((earlier) => !earlier.mayBeLost)
    ) {
      return false;
    }

    if (!query.mayBeLost) {
      this.#answered = query.completes ?? this.#answered;
    }

    this.#waiting = this.#waiting.slice(at + 1);

    return true;
  }

  // Whether there is no reply left to wait for.
  #hasReplies(): boolean {
    return this.#isGone || this.#isSilent || this.#waiting.length === 0;
  }

  // A reply that comes later would show up in the shell.
  async #readReplies(): Promise<void> {
    const asked = this.#lastAsked;

    await this.#waitUntil(() => this.#hasReplies(), REPLY_MS);

    if (this.#lastAsked === asked) {
      this.#isSilent = this.#waiting.length > 0;
    }
  }

  #takeReplies(read: TerminalRead): void {
    const forged = read.replies.filter((reply) => !this.#takeReply(reply));

    if (forged.length > 0 && !this.#isLeaving) {
      this.#endForged();
    }
  }

  // Ends at the latest when the time is up, whatever is read meanwhile. All
  // callers then do less, never more.
  async #waitUntil(isDone: () => boolean, milliseconds: number): Promise<void> {
    let isLate = false;

    const endWait = async (): Promise<void> => {
      await this.#io.wait(milliseconds);
      isLate = true;
    };

    const waitOn = async (timeUp: Promise<void>): Promise<void> => {
      if (!isLate && !isDone()) {
        await Promise.race([this.#heard.promise, timeUp]);
        await waitOn(timeUp);
      }
    };

    if (!isDone()) {
      await waitOn(endWait());
    }
  }

  #end(error: PromptClosedError): void {
    this.#ending ??= error;
    this.#current?.close(this.#ending);
    this.#current = null;
    this.#wakeWaiting();
  }

  #wakeWaiting(): void {
    this.#heard.resolve(null);
    this.#heard = Promise.withResolvers<null>();
  }

  readonly #endInput = (): void => {
    this.#isGone = true;
    this.#end(new PromptClosedError(null));
  };

  // Whoever wrote the reply may have written keys as well.
  #endForged(): void {
    const current = this.#current;

    if (current !== null) {
      current.question.playSafe();
      this.#io.output.write(current.question.redraw(null));
    }

    this.#end(new PromptClosedError(WRONG_REPLY));
  }

  // Raw mode keeps the terminal from sending signals by itself. 0 is the whole
  // foreground group, as it is for the terminal, so a script around this
  // command ends too.
  #signalGroup(signal: NodeJS.Signals): void {
    this.#io.host.kill(0, signal);
  }

  // The others in the group may end at once, and then the shell has the
  // terminal. So it is given back first.
  async #interrupt(signal: KeySignal): Promise<void> {
    this.#isLeaving = true;
    await this.#readReplies();
    this.#letGo();

    if (this.#current !== null) {
      this.#io.output.write("\n");
    }

    if (this.#io.host.hasJobControl) {
      this.#signalGroup(signal);
    } else {
      this.#io.host.exit(INTERRUPTED_EXIT_CODE);
    }
  }

  async #stop(): Promise<void> {
    const stopped = Promise.withResolvers<null>();
    this.#stopped = stopped;
    await this.#readReplies();

    // Another signal can have stopped it meanwhile.
    if (this.#stopped === stopped && !this.#isLeaving) {
      this.#signalGroup("SIGTSTP");
    }
  }

  // Which signal the terminal would send for what was typed.
  #signalFor(control: string): KeySignal | null {
    if (control.includes(INTERRUPT)) {
      return "SIGINT";
    }

    if (!this.#io.host.hasJobControl) {
      return null;
    }

    if (control.includes(QUIT)) {
      return "SIGQUIT";
    }

    return control.includes(SUSPEND) ? "SIGTSTP" : null;
  }

  readonly #read = (chunk: Buffer | string): void => {
    const text = String(chunk);
    const read = this.#reads.parse(text);
    this.#wakeWaiting();

    if (this.#isLeaving || this.#stopped !== null) {
      this.#takeReplies(read);

      return;
    }

    if (this.#holdsEscape) {
      this.#holdsEscape = false;

      if (!read.continuesEscape) {
        this.#take("escape");
      }
    }

    // A terminal that never closes a paste must not lock the person in.
    const control = new Set(text).size === 1 && read.pasted ? text : read.typed;

    const signal = this.#signalFor(control);

    if (signal !== null) {
      this.#takeReplies(read);

      if (signal === "SIGTSTP") {
        void this.#stop();
      } else {
        void this.#interrupt(signal);
      }

      return;
    }

    // In raw mode Enter is a carriage return. A line feed means that the
    // terminal is no longer in the state it was put in.
    if (read.typed.includes("\n")) {
      this.#hold();
    }

    const isDropped = read.pasted || read.typedBeforeAnswer;

    if (isDropped) {
      this.#drop(read);
    }

    this.#takeReplies(read);
    this.#confirm();

    if (!isDropped && read.typed !== "") {
      this.#takeTyped(read);
    }
  };

  #confirm(): void {
    const current = this.#current;

    if (
      current !== null &&
      current.confirmAfter !== null &&
      this.#answered >= current.confirmAfter
    ) {
      this.#finish(current);
    }
  }

  #takeTyped(read: TerminalRead): void {
    const key = keyOf(read.typed);

    if (key === null) {
      this.#drop(read);
    } else if (key === "escape" && this.#waiting.length > 0) {
      // It may be the first byte of an answer. The next read shows it.
      this.#holdsEscape = true;
    } else {
      this.#take(key, read);
    }
  }

  #take(key: string, read = NOTHING_TYPED): void {
    if (this.#current === null || this.#answered < this.#current.openAfter) {
      this.#drop(read);
    } else {
      this.#press(this.#current, key);
    }
  }

  #drop(read: TerminalRead): void {
    const current = this.#current;

    if (!read.pasted && keyOf(read.typed) === "unknown") {
      this.#ignore(current);

      return;
    }

    this.#lineOpen = leavesLineOpen(read.typed, this.#lineOpen);

    if (current === null) {
      this.#dropped = read.pasted ? PASTED : (this.#dropped ?? TOO_EARLY);
    } else if (read.pasted) {
      this.#refuse(current, PASTED);
    } else {
      const early = current.notice ?? TOO_EARLY;
      this.#refuse(current, this.#isShown() ? SEVERAL : early);
    }
  }

  // Delete, F1 and the like answer nothing. Enter only says yes right after
  // `y`, so they put a yes or no question back to No.
  #ignore(current: CurrentQuestion | null): void {
    if (current === null) {
      return;
    }

    if (current.confirmAfter !== null) {
      this.#refuse(current, SEVERAL);
    } else if (current.question.takesTurns && !current.question.isSafe()) {
      current.question.playSafe();
      this.#ask(current.question.redraw(null));
    }
  }

  // The person gets one line on why a key did nothing.
  #refuse(current: CurrentQuestion, notice: string): void {
    this.#dropped = notice;
    current.question.playSafe();

    if (this.#answered >= current.openAfter) {
      current.openAfter = this.#lastAsked + 1;
    }

    current.confirmAfter = null;
    current.notice = notice;
    const drawn = current.question.redraw(notice);

    if (this.#reads.isPasting()) {
      this.#io.output.write(drawn);
    } else {
      this.#ask(drawn);
    }
  }

  #press(current: CurrentQuestion, key: string): void {
    if (key === "end of input") {
      this.#end(new PromptClosedError(null));
    } else if (key === "escape") {
      current.question.playSafe();
      this.#finish(current);
    } else if (key === "unknown") {
      this.#ignore(current);
    } else if (current.confirmAfter !== null) {
      this.#refuse(current, SEVERAL);
    } else if (key === "enter") {
      this.#pressEnter(current);
    } else if (isCharacter(key) && this.#lineOpen) {
      this.#refuse(current, LINE_OPEN);
    } else if (current.question.takesTurns && !this.#isShown()) {
      this.#lineOpen = leavesLineOpen(key, false);
      this.#refuse(current, TOO_EARLY);
    } else {
      this.#choose(current, key);
    }
  }

  // Whether the terminal has shown everything that was drawn.
  #isShown(): boolean {
    return this.#answered === this.#lastAsked;
  }

  #pressEnter(current: CurrentQuestion): void {
    if (this.#lineOpen) {
      this.#lineOpen = false;
      this.#refuse(current, current.question.hint);
    } else if (current.question.isSafe()) {
      this.#finish(current);
    } else if (this.#isShown()) {
      current.confirmAfter = this.#lastAsked + 1;
      this.#ask();
    } else {
      this.#refuse(current, TOO_EARLY);
    }
  }

  #choose(current: CurrentQuestion, key: string): void {
    const wasOpen = this.#lineOpen;
    this.#lineOpen = false;
    const result = current.question.onKey(key);

    if (result === "refused") {
      this.#lineOpen = isCharacter(key);
      this.#refuse(current, this.#lineOpen ? LINE_OPEN : current.question.hint);
    } else if (result === "changed" || wasOpen) {
      current.notice = null;
      this.#ask(current.question.redraw(null));
    }
  }

  #finish(current: CurrentQuestion): void {
    this.#dropped = null;
    this.#current = null;
    current.end();
  }

  readonly #suspend = (): void => {
    const { host } = this.#io;
    this.#letGo();
    // Without a listener the signal stops the process, which goes on from
    // here once it is continued.
    host.removeListener("SIGTSTP", this.#suspend);
    host.kill(host.pid, "SIGTSTP");
    host.on("SIGTSTP", this.#suspend);
    this.#takeBack("draw");
    this.#isBack = true;
  };

  readonly #continue = (): void => {
    this.#takeBack(this.#isBack ? "redraw" : "draw");
    this.#isBack = false;
  };

  // The shell had the terminal in between. Replies and the end of a paste may
  // have gone to it.
  #takeBack(how: "draw" | "redraw"): void {
    this.#stopped?.resolve(null);
    this.#stopped = null;

    if (this.#isGone) {
      return;
    }

    if (!this.#io.host.isInForeground()) {
      this.#leave();

      return;
    }

    this.#io.host.refreshSize();
    this.#hold();
    this.#reads = createReadParser();
    this.#waiting = this.#waiting.map((query) => ({
      ...query,
      mayBeLost: true,
    }));
    this.#holdsEscape = false;
    const current = this.#current;

    if (current === null) {
      this.#ask();

      return;
    }

    current.confirmAfter = null;
    current.notice = null;
    current.openAfter = this.#lastAsked + 1;
    current.question.playSafe();
    this.#ask(current.question[how](null));
  }

  // It was sent to the background, where the terminal is no longer its own.
  #leave(): void {
    this.#isHeld = false;
    this.#io.input.pause();
    this.#endInput();
  }

  readonly #hostListeners = [
    ["SIGCONT", this.#continue],
    ["SIGTSTP", this.#suspend],
    ["exit", this.#letGo],
  ] as const;
}

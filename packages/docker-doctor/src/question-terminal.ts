import {
  setTimeout as sleep,
  setImmediate as nextTurn,
} from "node:timers/promises";

import { PromptClosedError } from "./prompt-closed-error";
import {
  ASK_CURSOR_POSITION,
  cursorRight,
  MARK_PASTES,
  SHOW_CURSOR,
  STOP_MARKING_PASTES,
} from "./terminal-control";
import {
  createReadParser,
  isCharacter,
  keyOf,
  leavesLineOpen,
} from "./terminal-reads";
import type { TerminalRead } from "./terminal-reads";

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
  write: (chunk: string) => void;
}

// The parts of `process` that the terminal needs.
export interface TerminalHost {
  exit: (code: number) => void;
  kill: (pid: number, signal: NodeJS.Signals) => void;
  on: (event: string, listener: () => void) => void;
  readonly pid: number;
  removeListener: (event: string, listener: () => void) => void;
}

export interface TerminalIO {
  readonly host: TerminalHost;
  readonly input: TerminalInput;
  readonly output: TerminalOutput;
  // Ends after a while in which the terminal had time to answer.
  readonly silence: (milliseconds: number) => Promise<void>;
}

/**
 * What a key did. A changed choice is drawn again. A refused key was no answer
 * to this question.
 */
export type KeyResult = "changed" | "ignored" | "refused";

export interface OpenQuestion {
  readonly draw: (notice: string | null) => void;
  // Says which keys answer.
  readonly hint: string;
  // Enter would now set nothing off.
  readonly isSafe: () => boolean;
  readonly onKey: (key: string) => KeyResult;
  // Goes to the choice that sets nothing off.
  readonly playSafe: () => void;
  readonly redraw: (notice: string | null) => void;
  // Every key has to wait until the terminal has shown what the one before it
  // did, not only Enter.
  readonly takesTurns: boolean;
}

interface CurrentQuestion {
  // Enter was pressed. It counts once the terminal has answered this query and
  // sent nothing in between, because a paste would have gone on.
  confirmAfter: number | null;
  readonly close: () => void;
  readonly end: () => void;
  notice: string | null;
  // Keys count once the terminal has answered this query.
  openAfter: number;
  readonly question: OpenQuestion;
}

const TOO_EARLY = "Keys that came too early were dropped. Press them again.";
const PASTED = "Pasted text was dropped. Press one key at a time.";

const LINE_OPEN = "That is no answer. Press Backspace, then try again.";

const NOTHING_TYPED: TerminalRead = {
  columns: [],
  continuesEscape: false,
  pasteEnded: false,
  pasted: false,
  typed: "",
  typedBeforeAnswer: false,
};

const SILENCE_MS = 3000;
const LAST_ANSWER_MS = 1000;

const INTERRUPT = "\u0003";
const QUIT = "\u001C";
const SUSPEND = "\u001A";

const FALLBACK_COLUMNS = 80;

// Shift-F3 sends what a cursor in row 1 and column 2 would, and other modifiers
// go up to column 16.
const FIRST_QUERY_COLUMN = 17;
const NARROWEST_FOR_THAT = 20;
const LAST_QUERY_COLUMN = 99;

export const columnsOf = (output: TerminalOutput): number =>
  output.columns === undefined || output.columns < 1
    ? FALLBACK_COLUMNS
    : output.columns;

const PROCESS_IO: TerminalIO = {
  host: process,
  input: process.stdin,
  output: process.stdout,
  silence: async (milliseconds) => {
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
 */
export class QuestionTerminal {
  readonly output: TerminalOutput;

  readonly #io: TerminalIO;
  #reads = createReadParser();
  #current: CurrentQuestion | null = null;
  // Something was thrown away since the last answer. The rest of it may still
  // come, so the next question starts from the choice that sets nothing off.
  #dropped = false;
  #ended = false;
  // The line that is being typed cannot be an answer any more.
  #lineOpen = false;
  // The queries the terminal has not answered yet, oldest first. Each one puts
  // the cursor in another column, so an answer shows which one it is for.
  #waiting: { readonly column: number; readonly id: number }[] = [];
  #lastQuery = 0;
  #answered = 0;
  #isHeld = false;
  // The question is on screen again before SIGCONT is handled.
  #isBack = false;
  #holdsEscape = false;
  #heard = Promise.withResolvers<null>();

  constructor(io: TerminalIO = PROCESS_IO) {
    this.#io = io;
    this.output = io.output;
    this.#ended = hasEnded(io.input);

    for (const [event, listener] of this.#hostListeners) {
      io.host.on(event, listener);
    }

    io.input.on("data", this.#read);

    for (const event of ["close", "end", "error"]) {
      io.input.on(event, this.#endInput);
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
    if (!(await this.#answersQueries())) {
      throw new PromptClosedError("The terminal gave no answer.");
    }

    const { promise, reject, resolve } = Promise.withResolvers<null>();

    if (this.#dropped) {
      question.playSafe();
    }

    const notice = this.#dropped ? TOO_EARLY : null;

    this.#current = {
      close: () => {
        reject(new PromptClosedError("The input ended."));
      },
      confirmAfter: null,
      end: () => {
        resolve(null);
      },
      notice,
      openAfter: this.#lastQuery + 1,
      question,
    };

    question.draw(notice);
    this.#ask();
    await promise;
  }

  /** Gives the terminal back, as it was found. */
  async close(): Promise<void> {
    if (this.#answered > 0) {
      await this.#lastAnswers();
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

  #ask(): void {
    const columns = Math.min(columnsOf(this.#io.output), LAST_QUERY_COLUMN);
    const first = columns < NARROWEST_FOR_THAT ? 2 : FIRST_QUERY_COLUMN;
    this.#lastQuery += 1;
    const span = Math.max(1, columns - first + 1);
    const column = first + (this.#lastQuery % span);
    this.#waiting.push({ column, id: this.#lastQuery });
    this.#io.output.write(
      `${MARK_PASTES}\r${cursorRight(column - 1)}${ASK_CURSOR_POSITION}\r`
    );
  }

  #takeAnswer(column: number): void {
    const at = this.#waiting.findIndex((query) => query.column === column);

    if (at !== -1) {
      this.#answered = this.#waiting[at].id;
      this.#waiting = this.#waiting.slice(at + 1);
    }
  }

  // Whether the terminal sent something before it was silent for a while.
  async #hears(milliseconds: number): Promise<boolean> {
    const silence = async (): Promise<string> => {
      await this.#io.silence(milliseconds);

      return "silence";
    };

    return (await Promise.race([this.#heard.promise, silence()])) === null;
  }

  // The wait only ever ends in no question.
  async #answersQueries(): Promise<boolean> {
    if (this.#ended || this.#answered > 0) {
      return !this.#ended;
    }

    const heard = await this.#hears(SILENCE_MS);

    return (heard || this.#answered > 0) && (await this.#answersQueries());
  }

  // An answer that comes after the exit would show up in the shell.
  async #lastAnswers(): Promise<void> {
    if (
      !this.#ended &&
      this.#waiting.length > 0 &&
      (await this.#hears(LAST_ANSWER_MS))
    ) {
      await this.#lastAnswers();
    }
  }

  readonly #endInput = (): void => {
    this.#ended = true;
    this.#current?.close();
    this.#current = null;
    this.#heard.resolve(null);
  };

  #interrupt(): void {
    this.#letGo();

    if (this.#current !== null) {
      this.#io.output.write("\n");
    }

    this.#endInput();
    this.#io.host.exit(130);
  }

  // Raw mode keeps the terminal from sending these signals by itself.
  #actOnControl(control: string): boolean {
    if (control.includes(INTERRUPT)) {
      this.#interrupt();

      return true;
    }

    for (const [key, signal] of [
      [QUIT, "SIGQUIT"],
      [SUSPEND, "SIGTSTP"],
    ] as const) {
      if (control.includes(key)) {
        // 0 is the whole foreground group, as it is for the terminal.
        this.#io.host.kill(0, signal);

        return true;
      }
    }

    return false;
  }

  readonly #read = (chunk: Buffer | string): void => {
    const text = String(chunk);
    const read = this.#reads.parse(text);
    this.#heard.resolve(null);
    this.#heard = Promise.withResolvers<null>();

    if (this.#holdsEscape) {
      this.#holdsEscape = false;

      if (!read.continuesEscape) {
        this.#take("escape");
      }
    }

    // A terminal that never closes a paste must not lock the person in.
    const control = new Set(text).size === 1 && read.pasted ? text : read.typed;

    if (this.#actOnControl(control)) {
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

    for (const column of read.columns) {
      this.#takeAnswer(column);
    }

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
      this.#dropped = false;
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
    this.#dropped = true;
    this.#lineOpen = leavesLineOpen(read.typed, this.#lineOpen);
    const current = this.#current;

    if (current !== null) {
      const early = current.notice ?? TOO_EARLY;
      const isPaste = read.pasted || this.#isShown();
      this.#refuse(current, isPaste ? PASTED : early);
    } else if (read.pasteEnded && this.#waiting.length > 0) {
      // The answer may have come in the middle of the paste.
      this.#ask();
    }
  }

  // The person gets one line on why a key did nothing.
  #refuse(current: CurrentQuestion, notice: string): void {
    this.#dropped = true;
    current.question.playSafe();

    if (this.#answered >= current.openAfter) {
      current.openAfter = this.#lastQuery + 1;
    }

    current.confirmAfter = null;
    current.notice = notice;
    current.question.redraw(notice);

    if (!this.#reads.isPasting()) {
      this.#ask();
    }
  }

  #press(current: CurrentQuestion, key: string): void {
    if (key === "end of input") {
      this.#endInput();
    } else if (key === "escape" || key === "unknown") {
      this.#dropped = key === "unknown";
      current.question.playSafe();
      this.#finish(current);
    } else if (current.confirmAfter !== null) {
      this.#refuse(current, PASTED);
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
    return this.#answered === this.#lastQuery;
  }

  #pressEnter(current: CurrentQuestion): void {
    if (this.#lineOpen) {
      this.#lineOpen = false;
      this.#refuse(current, current.question.hint);
    } else if (current.question.isSafe()) {
      this.#dropped = false;
      this.#finish(current);
    } else if (this.#isShown()) {
      current.confirmAfter = this.#lastQuery + 1;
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
      current.question.redraw(null);
      this.#ask();
    }
  }

  #finish(current: CurrentQuestion): void {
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

  // The shell had the terminal in between. Answers and the end of a paste may
  // have gone to it.
  #takeBack(how: "draw" | "redraw"): void {
    this.#hold();
    this.#reads = createReadParser();
    this.#waiting = [];
    this.#holdsEscape = false;
    const current = this.#current;

    if (current !== null) {
      this.#dropped = true;
      current.confirmAfter = null;
      current.notice = null;
      current.openAfter = this.#lastQuery + 1;
      current.question.playSafe();
      current.question[how](null);
    }

    this.#ask();
  }

  readonly #hostListeners = [
    ["SIGCONT", this.#continue],
    ["SIGTSTP", this.#suspend],
    ["exit", this.#letGo],
  ] as const;
}

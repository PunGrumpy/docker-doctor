import { setImmediate as nextTurn } from "node:timers/promises";

import { createRandom } from "../../core/test/random";
import type { QuestionTerminal, TerminalIO } from "../src/question-terminal";

const ESCAPE = String.fromCodePoint(0x1b);
const PASTE_START = `${ESCAPE}[200~`;
const PASTE_END = `${ESCAPE}[201~`;
const HIDE_CURSOR = `${ESCAPE}[?25l`;

const TOKEN = new RegExp(
  `${ESCAPE}(?:\\[(?<args>[?\\d;]*)(?<command>[A-Za-z])|(?<cursor>[78]))|[\\s\\S]`,
  "gu"
);

const CONTROL = /\p{Cc}/gu;

/** Lets everything run that does not wait for the terminal. */
export const settle = async (turns = 8): Promise<void> => {
  if (turns > 0) {
    await nextTurn();
    await settle(turns - 1);
  }
};

// The listeners of one part of the process, called in the order they came.
const createListeners = <T extends (...args: never[]) => void>() => {
  const listeners = new Map<string, T[]>();
  const of = (event: string): T[] => listeners.get(event) ?? [];

  return {
    clear: () => {
      listeners.clear();
    },
    of,
    on: (event: string, listener: T): void => {
      listeners.set(event, [...of(event), listener]);
    },
    removeListener: (event: string, listener: T): void => {
      listeners.set(
        event,
        of(event).filter((other) => other !== listener)
      );
    },
  };
};

interface Place {
  readonly column: number;
  readonly row: number;
}

interface FakeState {
  columns: number;
  cursorShown: boolean;
  exitCode: number | null;
  holdsOutput: boolean;
  // False once the shell let it go on with `bg`.
  isInForeground: boolean;
  isRead: boolean;
  lastQuestion: string;
  marksPastes: boolean;
  // The keys pressed since the last question was on screen. A paste is one
  // entry, so it breaks up the keys around it.
  pressed: string[];
  rawMode: boolean;
  rows: number;
  // The terminal sends the signals of Ctrl-C, Ctrl-Z and Ctrl-\.
  sendsSignals: boolean;
  // The system stopped it, because it used the terminal from the background.
  wasStopped: boolean;
}

interface FakeTerminalOptions {
  readonly answersQueries?: boolean;
  readonly columns?: number;
  readonly hasJobControl?: boolean;
  // Whether there is an `stty`.
  readonly hasStty?: boolean;
  readonly marksPastes?: boolean;
  readonly rows?: number;
  readonly seed?: number;
  // How it was before the command started.
  readonly sendsSignals?: boolean;
}

interface Wait {
  readonly end: () => void;
  readonly until: number;
}

const SIGNAL_OF = new Map([
  ["\u0003", "SIGINT"],
  ["\u001A", "SIGTSTP"],
  ["\u001C", "SIGQUIT"],
]);

/** What a terminal sends when its cursor is there. */
export const replyFrom = ({ column, row }: Place): string =>
  `${ESCAPE}[${row};${column}R`;

/**
 * A terminal and the person at it. It keeps a screen, as a person would see
 * it: text wraps at the width, and escape sequences move the cursor and clear.
 *
 * What the terminal gets waits in one line, answers to queries included, and
 * the test says when it is read and in pieces of which size. The test can also
 * hold back what the program draws.
 */
export const createFakeTerminal = ({
  answersQueries = true,
  columns = 80,
  hasJobControl = true,
  hasStty = hasJobControl,
  marksPastes = true,
  rows = 24,
  seed = 1,
  sendsSignals = hasJobControl,
}: FakeTerminalOptions = {}) => {
  const random = createRandom(seed);
  const input = createListeners<(chunk: Buffer) => void>();
  const signals = createListeners<() => void>();
  const lines = [""];
  const held: string[] = [];
  // How many places each query was drawn from.
  const drawnFrom: number[] = [];
  // Where the cursor was for each query.
  const asked: Place[] = [];
  let waits: Wait[] = [];
  let now = 0;
  // The width that the program believes in, when it was not told of a new one.
  let knownColumns: number | null = null;
  let saved: Place = { column: 0, row: 0 };
  let received = "";
  let row = 0;
  let column = 0;
  // Node keeps the mode it set last and skips a call that asks for the same.
  let modeInNode = false;
  let beforeRelease: (() => void) | null = null;

  const state: FakeState = {
    columns,
    cursorShown: true,
    exitCode: null,
    holdsOutput: false,
    isInForeground: true,
    isRead: false,
    lastQuestion: "",
    marksPastes: false,
    pressed: [],
    rawMode: false,
    rows,
    sendsSignals,
    wasStopped: false,
  };

  const signal = (name: string): void => {
    for (const listener of signals.of(name)) {
      listener();
    }
  };

  const receive = (text: string): void => {
    const places = [...SIGNAL_OF.keys()].flatMap((key) => {
      const place = text.indexOf(key);

      return place === -1 ? [] : [place];
    });

    const at =
      state.sendsSignals && places.length > 0 ? Math.min(...places) : -1;

    const kept = at === -1 ? text : text.slice(0, at);
    // The line discipline of a terminal that is not in raw mode.
    received += state.rawMode ? kept : kept.replaceAll("\r", "\n");

    if (at !== -1) {
      // Along with the signal, all that was not read is lost.
      received = "";
      signal(SIGNAL_OF.get(text[at]) ?? "");
      receive(text.slice(at + 1));
    }
  };

  // The first row on the screen. The ones above it have scrolled away.
  const topRow = (): number => Math.max(0, lines.length - state.rows);

  const nextRow = (): void => {
    column = 0;
    row += 1;

    if (row === lines.length) {
      lines.push("");
    }
  };

  const put = (character: string): void => {
    if (column >= state.columns) {
      nextRow();
    }

    const line = lines[row].padEnd(column);
    lines[row] = line.slice(0, column) + character + line.slice(column + 1);
    column += 1;
  };

  const setMode = (mode: string, on: boolean): void => {
    if (mode === "?25") {
      state.cursorShown = on;
    } else if (mode === "?2004") {
      state.marksPastes = on && marksPastes;
    }
  };

  const moveTo = (args: string): void => {
    const [toRow = 1, toColumn = 1] = args.split(";").map(Number);
    row = topRow() + Math.min(state.rows, toRow) - 1;
    column = Math.min(state.columns, toColumn) - 1;

    while (lines.length <= row) {
      lines.push("");
    }
  };

  const control = (command: string, args: string): void => {
    if (command === "A") {
      row = Math.max(topRow(), row - Math.max(1, Number(args)));
    } else if (command === "H") {
      moveTo(args);
    } else if (command === "K" || command === "J") {
      lines[row] = lines[row].slice(0, column);
      lines.fill("", command === "J" ? row + 1 : lines.length);
    } else if (command === "n") {
      const place = { column: column + 1, row: row - topRow() + 1 };
      asked.push(place);

      if (answersQueries) {
        receive(replyFrom(place));
      }
    } else {
      setMode(args, command === "h");
    }
  };

  const show = (chunk: string): void => {
    // Only a new question hides the cursor.
    if (chunk.includes(HIDE_CURSOR)) {
      state.lastQuestion = chunk;
      state.pressed = [];
    }

    for (const { 0: token, groups } of chunk.matchAll(TOKEN)) {
      if (groups?.command !== undefined) {
        control(groups.command, groups.args);
      } else if (groups?.cursor === "7") {
        saved = { column, row };
      } else if (groups?.cursor === "8") {
        ({ column, row } = saved);
      } else if (token === "\n") {
        nextRow();
      } else if (token === "\r") {
        column = 0;
      } else {
        put(token);
      }
    }
  };

  const showHeld = (): void => {
    state.holdsOutput = false;

    for (const chunk of held.splice(0)) {
      show(chunk);
    }
  };

  const giveBack = (): void => {
    state.rawMode = false;
    state.sendsSignals = sendsSignals;
  };

  const shellTakesOver = (): void => {
    giveBack();
    state.marksPastes = false;
    state.cursorShown = true;
    received = "";
  };

  const touchTerminal = (): void => {
    state.wasStopped ||= !state.isInForeground;
  };

  const stty = (args: readonly string[]): string | null => {
    touchTerminal();

    if (!hasStty) {
      return null;
    }

    if (args.includes("found")) {
      beforeRelease?.();
      giveBack();
    } else if (!args.includes("-g")) {
      state.rawMode = args.includes("-icanon") && args.includes("-echo");
    }

    return "found\n";
  };

  // Nothing runs after an exit but its listeners.
  const exit = (code: number): void => {
    if (state.exitCode === null) {
      signal("exit");
      showHeld();
      state.exitCode = code;
      signals.clear();
    }
  };

  const io: TerminalIO = {
    host: {
      exit,
      hasQuitKey: hasJobControl,
      isInForeground: () => state.isInForeground,
      isSignalled: () => hasJobControl,
      on: signals.on,
      refreshSize: () => {
        knownColumns = null;
      },
      removeListener: signals.removeListener,
      // The process stops here, and `fg` lets it go on.
      stop: () => {
        shellTakesOver();
        setImmediate(() => {
          signal("SIGCONT");
        });
      },
      stty,
    },
    input: {
      isTTY: true,
      on: input.on,
      pause: () => {
        state.isRead = false;
      },
      removeListener: input.removeListener,
      resume: () => {
        state.isRead = true;
      },
      setRawMode: (mode) => {
        if (!mode) {
          beforeRelease?.();
        }

        touchTerminal();

        if (mode !== modeInNode && state.exitCode === null) {
          modeInNode = mode;
          state.rawMode = mode;
          state.sendsSignals = !mode && sendsSignals;
        }
      },
    },
    output: {
      get columns() {
        return knownColumns ?? state.columns;
      },
      get rows() {
        return state.rows;
      },
      write: (chunk) => {
        if (state.exitCode !== null) {
          return;
        }

        if (state.holdsOutput) {
          held.push(chunk);
        } else {
          show(chunk);
        }
      },
    },
    randomBelow: (limit) => {
      drawnFrom.push(limit);

      return Math.floor(random() * limit);
    },
    wait: async (milliseconds) => {
      if (milliseconds === 0) {
        await nextTurn();

        return;
      }

      const { promise, resolve } = Promise.withResolvers<null>();
      waits.push({
        end: () => {
          resolve(null);
        },
        until: now + milliseconds,
      });
      await promise;
    },
  };

  // What cli.ts does with the signals.
  const exitThrough = (terminal: Pick<QuestionTerminal, "leave">): void => {
    for (const [name, code] of [
      ["SIGINT", 130],
      ["SIGQUIT", 131],
      ["SIGTERM", 143],
    ] as const) {
      signals.on(name, () => {
        void terminal.leave(() => {
          exit(code);
        });
      });
    }
  };

  const sendInput = (event: string, chunk = ""): void => {
    for (const listener of input.of(event)) {
      listener(Buffer.from(chunk));
    }
  };

  // Hands the program one read. Outside raw mode that is one whole line.
  const read = (size = received.length): boolean => {
    const length = state.rawMode ? size : received.indexOf("\n") + 1;
    const chunk = received.slice(0, length);

    if (chunk === "" || !state.isRead || state.exitCode !== null) {
      return false;
    }

    touchTerminal();
    received = received.slice(length);
    sendInput("data", chunk);

    return true;
  };

  const readAll = async (size?: number): Promise<void> => {
    await settle();

    if (read(size)) {
      await readAll(size);
    }
  };

  const press = (key: string): void => {
    state.pressed.push(key);
    receive(key);
  };

  const markPaste = (text: string): string =>
    state.marksPastes ? `${PASTE_START}${text}${PASTE_END}` : text;

  // Text that nobody typed.
  const receivePaste = (text: string): void => {
    state.pressed.push("a paste");
    receive(text);
  };

  // Each key is read before the next one is pressed.
  const hit = async (...keys: string[]): Promise<void> => {
    const [key, ...rest] = keys;

    if (key !== undefined) {
      press(key);
      await readAll();
      await hit(...rest);
    }
  };

  return {
    asked,
    close: () => {
      sendInput("end");
    },
    /** Where the cursor is on the screen, from 0. */
    cursor: (): Place => ({ column, row: row - topRow() }),
    /** The pieces of a paste as a slow line carries them, marks included. */
    cutPaste: (text: string, size: number): string[] => {
      const marked = markPaste(text);

      return Array.from({ length: Math.ceil(marked.length / size) }, (_, i) =>
        marked.slice(i * size, (i + 1) * size)
      );
    },
    drawnFrom,
    exitThrough,
    /** Whether the program listens to a signal. */
    handles: (name: string): boolean => signals.of(name).length > 0,
    hit,
    io,
    /** What the next command would read. */
    leftForTheShell: () => received,
    listeners: () => input.of("data").length,
    /** Runs before the program puts the terminal back. */
    onRelease: (listener: () => void): void => {
      beforeRelease = listener;
    },
    /** Lets time go by. Nothing else here takes any. */
    passTime: async (milliseconds: number): Promise<void> => {
      await settle();
      now += milliseconds;

      for (const { end } of waits.filter(({ until }) => until <= now)) {
        end();
      }

      waits = waits.filter(({ until }) => until > now);
      await settle();
    },
    paste: (text: string) => {
      receivePaste(markPaste(text));
    },
    press,
    read,
    readAll,
    receivePaste,
    resizeUnseen: (width: number): void => {
      knownColumns = state.columns;
      state.columns = width;
    },
    screen: () =>
      lines
        .flatMap((line) => (line === "" ? [] : [line.replaceAll(CONTROL, "")]))
        .join("\n"),
    shellTakesOver,
    showHeld,
    signal,
    state,
  };
};

export type FakeTerminal = ReturnType<typeof createFakeTerminal>;

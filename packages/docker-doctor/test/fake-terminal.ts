import { PassThrough } from "node:stream";

import { PromptClosedError } from "../src/prompts";
import type { PromptIO } from "../src/prompts";

const ROWS = 400;
const ESCAPE = String.fromCodePoint(0x1b);
const PASTE_START = `${ESCAPE}[200~`;
const PASTE_END = `${ESCAPE}[201~`;

const TOKEN = new RegExp(
  `${ESCAPE}\\[(?<args>[?\\d;]*)(?<command>[A-Za-z])|[\\s\\S]`,
  "gu"
);

/**
 * A terminal that keeps a screen, as a person would see it: text wraps at the
 * width, and escape sequences move the cursor and clear.
 */
export const createFakeTerminal = (columns: number) => {
  const stream = new PassThrough();
  const lines = Array.from({ length: ROWS }, () => "");
  let row = 0;
  let column = 0;

  const state = {
    columns,
    cursorShown: true,
    marksPastes: false,
    rawMode: false,
    // What was typed, pastes left out.
    typed: "",
  };

  const put = (character: string): void => {
    if (column >= state.columns) {
      column = 0;
      row += 1;
    }

    const line = lines[row].padEnd(column);
    lines[row] = line.slice(0, column) + character + line.slice(column + 1);
    column += 1;
  };

  const control = (command: string, args: string): void => {
    if (command === "A") {
      row = Math.max(0, row - Math.max(1, Number(args)));
    } else if (command === "K" || command === "J") {
      lines[row] = lines[row].slice(0, column);
      lines.fill("", command === "J" ? row + 1 : ROWS);
    } else if (args === "?25") {
      state.cursorShown = command === "h";
    } else if (args === "?2004") {
      state.marksPastes = command === "h";
    }
  };

  const write = (chunk: string): void => {
    for (const { 0: token, groups } of chunk.matchAll(TOKEN)) {
      if (groups?.command !== undefined) {
        control(groups.command, groups.args);
      } else if (token === "\n") {
        row += 1;
      } else if (token === "\r") {
        column = 0;
      } else {
        put(token);
      }
    }
  };

  const io: PromptIO = {
    input: Object.assign(stream, {
      isTTY: true,
      setRawMode: (mode: boolean) => {
        state.rawMode = mode;
      },
    }),
    // The real CLI exits here, so no later question may come up.
    onInterrupt: () => {
      throw new PromptClosedError("Ctrl-C");
    },
    output: {
      get columns() {
        return state.columns;
      },
      write,
    },
  };

  return {
    close: () => {
      stream.end();
    },
    io,
    paste: (text: string) => {
      stream.write(
        state.marksPastes ? `${PASTE_START}${text}${PASTE_END}` : text
      );
    },
    screen: () => lines.filter((line) => line !== "").join("\n"),
    state,
    stream,
    type: (keys: string) => {
      state.typed += keys;
      stream.write(keys);
    },
  };
};

export type FakeTerminal = ReturnType<typeof createFakeTerminal>;

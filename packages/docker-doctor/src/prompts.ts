import { on } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

import chalk from "chalk";

import {
  CLEAR_TO_LINE_END,
  CLEAR_TO_SCREEN_END,
  cursorUp,
  HIDE_CURSOR,
  MARK_PASTES,
  SHOW_CURSOR,
  STOP_MARKING_PASTES,
} from "./terminal-control";
import { readTypedInput } from "./typed-input";

interface KeypressKey {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

export interface PromptInput extends NodeJS.ReadableStream {
  destroyed?: boolean;
  isTTY?: boolean;
  readableEnded?: boolean;
  setRawMode?: (mode: boolean) => void;
}

export interface PromptOutput {
  columns?: number;
  write: (chunk: string) => void;
}

export interface PromptIO {
  readonly input: PromptInput;
  readonly onInterrupt?: () => never | void;
  readonly output: PromptOutput;
}

// The input ended while a question was open. Nobody answered it, so no caller
// may act as if somebody had.
export class PromptClosedError extends Error {
  override readonly name = "PromptClosedError";
}

export interface MultiSelectOption {
  label: string;
  selected: boolean;
}

const DEFAULT_IO: PromptIO = {
  input: process.stdin,
  output: process.stdout,
};

// Arrow keys and their vim equivalents flip a yes/no prompt.
const TOGGLE_KEYS = new Set([
  "left",
  "right",
  "up",
  "down",
  "h",
  "l",
  "j",
  "k",
]);

const isKeypressKey = (value: unknown): value is KeypressKey =>
  typeof value === "object" && value !== null;

const isString = (value: unknown): value is string => typeof value === "string";

const isSubmitKey = (str: string, key: KeypressKey): boolean =>
  key.name === "return" || key.name === "enter" || str === "\r" || str === "\n";

const INTERRUPT = "\u0003";

const isInterruptKey = (key: KeypressKey): boolean =>
  key.ctrl === true && key.name === "c";

const isEndOfInputKey = (key: KeypressKey): boolean =>
  key.ctrl === true && key.name === "d";

const FALLBACK_COLUMNS = 80;

const columnsOf = (output: PromptOutput): number =>
  output.columns === undefined || output.columns < 1
    ? FALLBACK_COLUMNS
    : output.columns;

const FIRST_WIDE_CODE_POINT = 0x11_00;

// Never less than what a terminal uses: every character that can take two
// columns counts as two.
const widthOf = (text: string): number => {
  let width = 0;

  for (const character of text) {
    width += (character.codePointAt(0) ?? 0) < FIRST_WIDE_CODE_POINT ? 1 : 2;
  }

  return width;
};

const clip = (text: string, maxWidth: number): string => {
  if (widthOf(text) <= maxWidth) {
    return text;
  }

  let clipped = "";

  // The ellipsis counts as two columns.
  for (const character of text) {
    if (widthOf(clipped + character) + 2 > maxWidth) {
      break;
    }

    clipped += character;
  }

  return `${clipped}…`;
};

interface PromptSpec<T> {
  // The lines under the question. None may wrap, because the next key press
  // moves up by their count to draw over them.
  readonly body: (columns: number) => string[];
  readonly fallback: () => T;
  readonly onKey: (str: string, key: KeypressKey) => boolean;
  readonly question: string;
  readonly summary: () => { readonly chosen: boolean; readonly text: string };
  readonly value: () => T;
}

const exitOnInterrupt = (): never => {
  process.exit(130);
};

type PromptOutcome = "answered" | "closed" | "interrupted";

const outcomeOf = (str: string, key: KeypressKey): PromptOutcome | null => {
  if (isInterruptKey(key)) {
    return "interrupted";
  }

  if (isEndOfInputKey(key)) {
    return "closed";
  }

  return isSubmitKey(str, key) ? "answered" : null;
};

const readAnswer = async <T>(
  spec: PromptSpec<T>,
  input: PromptInput,
  redraw: () => void
): Promise<PromptOutcome> => {
  const { keys, stop } = readTypedInput(input);

  try {
    for await (const [rawStr, rawKey] of on(keys, "keypress", {
      close: ["end"],
    })) {
      const str = isString(rawStr) ? rawStr : "";
      const key: KeypressKey = isKeypressKey(rawKey) ? rawKey : {};
      const outcome = outcomeOf(str, key);

      if (outcome !== null) {
        return outcome;
      }

      if (spec.onKey(str, key)) {
        redraw();
      }
    }
  } finally {
    stop();
  }

  return "closed";
};

const hasEnded = (input: PromptInput): boolean =>
  input.readableEnded === true || input.destroyed === true;

const runKeypressPrompt = async <T>(
  spec: PromptSpec<T>,
  io: PromptIO = DEFAULT_IO
): Promise<T> => {
  const { input, onInterrupt = exitOnInterrupt, output } = io;

  if (input.isTTY !== true) {
    return spec.fallback();
  }

  const questionLine = `  ${chalk.green("✔")} ${chalk.bold(spec.question)}`;
  const questionWidth = widthOf(`  ✔ ${spec.question}`);
  const firstColumns = columnsOf(output);
  let bodyHeight = 0;

  // The question is drawn once. It can be longer than the terminal is wide,
  // and how many rows it then takes is not known here.
  const drawBody = (): void => {
    const lines = spec.body(columnsOf(output));
    bodyHeight = lines.length;
    output.write(
      lines.map((line) => `\r${CLEAR_TO_LINE_END}${line}\n`).join("")
    );
  };

  const redraw = (): void => {
    output.write(`${cursorUp(bodyHeight)}\r`);
    drawBody();
  };

  // Also runs when a signal handler exits in the middle of the question.
  const showCursor = (): void => {
    output.write(`${STOP_MARKING_PASTES}${SHOW_CURSOR}`);
  };

  process.once("exit", showCursor);
  input.setRawMode?.(true);
  input.resume();
  output.write(
    `${HIDE_CURSOR}${MARK_PASTES}\r${CLEAR_TO_LINE_END}${questionLine}\n`
  );
  drawBody();

  let outcome: PromptOutcome;

  try {
    outcome = hasEnded(input)
      ? "closed"
      : await readAnswer(spec, input, redraw);
  } finally {
    input.setRawMode?.(false);
    input.pause();
    process.removeListener("exit", showCursor);
    showCursor();
  }

  if (outcome === "interrupted") {
    output.write("\n");
    onInterrupt();

    return spec.fallback();
  }

  if (outcome === "closed") {
    output.write("\n");

    throw new PromptClosedError(`No answer to: ${spec.question}`);
  }

  const { chosen, text } = spec.summary();
  const color = chosen ? chalk.cyan : chalk.dim;
  const columns = Math.min(firstColumns, columnsOf(output));

  if (questionWidth + widthOf(` › ${text}`) <= columns) {
    output.write(
      `${cursorUp(bodyHeight + 1)}\r${CLEAR_TO_SCREEN_END}${questionLine} › ${color(text)}\n`
    );
  } else {
    output.write(
      `${cursorUp(bodyHeight)}\r${CLEAR_TO_SCREEN_END}  › ${color(clip(text, columns - widthOf("  › ")))}\n`
    );
  }

  return spec.value();
};

const QUIET_MS = 20;

const waitForQuiet = async (): Promise<void> => {
  await sleep(QUIET_MS);
};

// The next question reports a failed read.
const ignoreError = (): void => undefined;

/**
 * Throws away what was typed or pasted before the question was on screen, so
 * it cannot answer a question nobody has read. Ctrl-C still counts.
 */
export const discardPendingInput = async (
  io: PromptIO = DEFAULT_IO,
  quiet = waitForQuiet
): Promise<void> => {
  const { input, onInterrupt = exitOnInterrupt } = io;

  if (input.isTTY !== true || hasEnded(input)) {
    return;
  }

  let received = false;
  let interrupted = false;

  const discard = (chunk: Buffer | string): void => {
    received = true;
    interrupted ||= String(chunk).includes(INTERRUPT);
  };

  // A long paste arrives in several reads, so one quiet moment ends it.
  const discardUntilQuiet = async (): Promise<void> => {
    received = false;
    await quiet();

    if (received && !interrupted) {
      await discardUntilQuiet();
    }
  };

  input.on("data", discard);
  input.on("error", ignoreError);
  // Without raw mode a line that was not ended with Enter stays hidden.
  input.setRawMode?.(true);
  input.resume();

  try {
    await discardUntilQuiet();
  } finally {
    input.setRawMode?.(false);
    input.pause();
    input.removeListener("data", discard);
    input.removeListener("error", ignoreError);
  }

  if (interrupted) {
    onInterrupt();
  }
};

export const askConfirm = async (
  question: string,
  defaultYes = false,
  io?: PromptIO
): Promise<boolean> => {
  let value = defaultYes;

  return await runKeypressPrompt(
    {
      body: () => [
        `${value ? chalk.cyan("❯ ") : "  "}${value ? chalk.cyan.bold("Yes") : chalk.dim("Yes")}`,
        `${value ? "  " : chalk.cyan("❯ ")}${value ? chalk.dim("No") : chalk.cyan.bold("No")}`,
      ],
      fallback: () => defaultYes,
      onKey: (str, key) => {
        if (key.name !== undefined && TOGGLE_KEYS.has(key.name)) {
          value = !value;

          return true;
        }

        if (str === "y" || str === "Y") {
          value = true;

          return true;
        }

        if (str === "n" || str === "N") {
          value = false;

          return true;
        }

        return false;
      },
      question,
      summary: () => ({ chosen: value, text: value ? "Yes" : "No" }),
      value: () => value,
    },
    io
  );
};

export const askSelect = async (
  question: string,
  options: string[],
  defaultIndex = 0,
  io?: PromptIO
): Promise<number> => {
  let index = defaultIndex;

  return await runKeypressPrompt(
    {
      body: (columns) =>
        options.map((option, i) => {
          const text = clip(option, columns - widthOf("❯ "));

          return i === index
            ? `${chalk.cyan("❯ ")}${chalk.cyan.bold(text)}`
            : `  ${chalk.dim(text)}`;
        }),
      fallback: () => defaultIndex,
      onKey: (_str, key) => {
        if (key.name === "up" || key.name === "k") {
          index = (index - 1 + options.length) % options.length;

          return true;
        }

        if (key.name === "down" || key.name === "j") {
          index = (index + 1) % options.length;

          return true;
        }

        return false;
      },
      question,
      summary: () => ({ chosen: true, text: options[index] }),
      value: () => index,
    },
    io
  );
};

export const askMultiSelect = async (
  question: string,
  options: MultiSelectOption[],
  io?: PromptIO
): Promise<number[]> => {
  let index = 0;
  const selected = options.map((option) => option.selected);

  const selectedIndices = (): number[] =>
    options.flatMap((_, i) => (selected[i] ? [i] : []));

  return await runKeypressPrompt(
    {
      body: (columns) => [
        ...options.map((option, i) => {
          const cursor = i === index ? chalk.cyan("❯ ") : "  ";
          const box = selected[i] ? chalk.cyan("[x]") : chalk.dim("[ ]");
          const label = clip(option.label, columns - widthOf("❯ [x] "));

          if (i === index) {
            return `${cursor}${box} ${chalk.cyan.bold(label)}`;
          }

          return `${cursor}${box} ${selected[i] ? label : chalk.dim(label)}`;
        }),
        `  ${chalk.dim(clip("space to toggle · enter to confirm", columns - 2))}`,
      ],
      fallback: selectedIndices,
      onKey: (str, key) => {
        if (key.name === "up" || key.name === "k") {
          index = (index - 1 + options.length) % options.length;

          return true;
        }

        if (key.name === "down" || key.name === "j") {
          index = (index + 1) % options.length;

          return true;
        }

        if (key.name === "space" || str === " ") {
          selected[index] = !selected[index];

          return true;
        }

        return false;
      },
      question,
      summary: () => {
        const chosen = options.flatMap((option, i) =>
          selected[i] ? [option.label] : []
        );

        return chosen.length > 0
          ? { chosen: true, text: chosen.join(", ") }
          : { chosen: false, text: "none" };
      },
      value: selectedIndices,
    },
    io
  );
};

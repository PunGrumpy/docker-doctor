import { on } from "node:events";
import readline from "node:readline";

import chalk from "chalk";

import {
  CLEAR_TO_LINE_END,
  cursorUp,
  HIDE_CURSOR,
  SHOW_CURSOR,
} from "./terminal-control";

interface KeypressKey {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

export interface PromptInput extends NodeJS.ReadableStream {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => void;
}

export interface PromptOutput {
  write: (chunk: string) => void;
}

export interface PromptIO {
  readonly input: PromptInput;
  readonly onInterrupt?: () => never | void;
  readonly output: PromptOutput;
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

const isInterruptKey = (key: KeypressKey): boolean =>
  key.ctrl === true && key.name === "c";

interface PromptSpec<T> {
  readonly fallback: () => T;
  readonly lineCount: number;
  readonly onKey: (str: string, key: KeypressKey) => boolean;
  readonly question: string;
  readonly renderBody: (write: (line: string) => void) => void;
  readonly summary: () => string;
  readonly value: () => T;
}

const exitOnInterrupt = (): never => {
  process.exit(130);
};

const runKeypressPrompt = async <T>(
  spec: PromptSpec<T>,
  io: PromptIO = DEFAULT_IO
): Promise<T> => {
  const { input, onInterrupt = exitOnInterrupt, output } = io;

  if (input.isTTY !== true) {
    return spec.fallback();
  }

  const writeLine = (line: string): void => {
    output.write(`\r${CLEAR_TO_LINE_END}${line}\n`);
  };

  const render = (firstTime = false): void => {
    if (!firstTime) {
      output.write(`${cursorUp(spec.lineCount)}\r`);
    }

    writeLine(`  ${chalk.green("✔")} ${chalk.bold(spec.question)}`);
    spec.renderBody(writeLine);
  };

  readline.emitKeypressEvents(input);
  input.setRawMode?.(true);
  input.resume();
  output.write(HIDE_CURSOR);
  render(true);

  let interrupted = false;

  try {
    for await (const [rawStr, rawKey] of on(input, "keypress")) {
      const str = isString(rawStr) ? rawStr : "";
      const key: KeypressKey = isKeypressKey(rawKey) ? rawKey : {};

      if (isInterruptKey(key) || isSubmitKey(str, key)) {
        interrupted = isInterruptKey(key);
        break;
      }

      if (spec.onKey(str, key)) {
        render();
      }
    }
  } finally {
    if (input.isTTY) {
      input.setRawMode?.(false);
    }

    input.pause();
    output.write(SHOW_CURSOR);
  }

  if (interrupted) {
    output.write("\n");
    onInterrupt();

    return spec.fallback();
  }

  output.write(`${cursorUp(spec.lineCount)}\r${CLEAR_TO_LINE_END}`);
  output.write(
    `  ${chalk.green("✔")} ${chalk.bold(spec.question)} › ${spec.summary()}\n`
  );
  output.write(`\r${CLEAR_TO_LINE_END}\n`.repeat(spec.lineCount - 1));
  output.write(cursorUp(spec.lineCount - 1));

  return spec.value();
};

export const askConfirm = async (
  question: string,
  defaultYes = false,
  io?: PromptIO
): Promise<boolean> => {
  let value = defaultYes;

  return await runKeypressPrompt(
    {
      fallback: () => defaultYes,
      lineCount: 3,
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
      renderBody: (writeLine) => {
        const yesPrefix = value ? chalk.cyan("❯ ") : "  ";
        const yesText = value ? chalk.cyan.bold("Yes") : chalk.dim("Yes");
        writeLine(`${yesPrefix}${yesText}`);

        const noPrefix = value ? "  " : chalk.cyan("❯ ");
        const noText = value ? chalk.dim("No") : chalk.cyan.bold("No");
        writeLine(`${noPrefix}${noText}`);
      },
      summary: () => (value ? chalk.cyan("Yes") : chalk.dim("No")),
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
      fallback: () => defaultIndex,
      lineCount: options.length + 1,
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
      renderBody: (writeLine) => {
        let i = 0;

        for (const option of options) {
          const isSelected = i === index;
          const prefix = isSelected ? chalk.cyan("❯ ") : "  ";
          const text = isSelected ? chalk.cyan.bold(option) : chalk.dim(option);
          writeLine(`${prefix}${text}`);
          i += 1;
        }
      },
      summary: () => chalk.cyan(options[index]),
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
      fallback: selectedIndices,
      lineCount: options.length + 2,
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
      renderBody: (writeLine) => {
        let i = 0;

        for (const option of options) {
          const isCursor = i === index;
          const cursor = isCursor ? chalk.cyan("❯ ") : "  ";
          const box = selected[i] ? chalk.cyan("[x]") : chalk.dim("[ ]");
          let text = chalk.dim(option.label);

          if (isCursor) {
            text = chalk.cyan.bold(option.label);
          } else if (selected[i]) {
            text = option.label;
          }

          writeLine(`${cursor}${box} ${text}`);
          i += 1;
        }

        writeLine(`  ${chalk.dim("space to toggle · enter to confirm")}`);
      },
      summary: () => {
        const chosen = options.flatMap((option, i) =>
          selected[i] ? [option.label] : []
        );

        return chosen.length > 0
          ? chalk.cyan(chosen.join(", "))
          : chalk.dim("none");
      },
      value: selectedIndices,
    },
    io
  );
};

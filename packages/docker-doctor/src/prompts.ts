import chalk from "chalk";

import { columnsOf } from "./question-terminal";
import type { KeyResult, QuestionTerminal } from "./question-terminal";
import {
  CLEAR_TO_LINE_END,
  CLEAR_TO_SCREEN_END,
  cursorUp,
  HIDE_CURSOR,
  SHOW_CURSOR,
} from "./terminal-control";

export interface MultiSelectOption {
  label: string;
  selected: boolean;
}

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

interface PromptSpec {
  // The lines under the question. None may wrap, because the next key press
  // moves up by their count to draw over them.
  readonly body: (columns: number) => string[];
  readonly hint: string;
  readonly isSafe: () => boolean;
  readonly onKey: (key: string) => KeyResult;
  readonly playSafe: () => void;
  readonly question: string;
  readonly summary: () => { readonly chosen: boolean; readonly text: string };
  readonly takesTurns: boolean;
}

const runPrompt = async (
  terminal: QuestionTerminal,
  spec: PromptSpec
): Promise<void> => {
  const { output } = terminal;
  const questionLine = `  ${chalk.green("✔")} ${chalk.bold(spec.question)}`;
  const questionWidth = widthOf(`  ✔ ${spec.question}`);
  let firstColumns = columnsOf(output);
  let bodyHeight = 0;

  const bodyText = (notice: string | null): string => {
    const columns = columnsOf(output);

    const lines = [
      ...(notice === null
        ? []
        : [`  ${chalk.yellow(clip(notice, columns - 2))}`]),
      ...spec.body(columns),
    ];

    const text = lines
      .map((line) => `\r${CLEAR_TO_LINE_END}${line}\n`)
      .join("");

    bodyHeight = lines.length;

    return `${text}${CLEAR_TO_SCREEN_END}`;
  };

  await terminal.open({
    // The question is drawn once. It can be longer than the terminal is wide,
    // and how many rows it then takes is not known here.
    draw: (notice) => {
      firstColumns = columnsOf(output);

      return `${HIDE_CURSOR}\r${CLEAR_TO_LINE_END}${questionLine}\n${bodyText(notice)}`;
    },
    hint: spec.hint,
    isSafe: spec.isSafe,
    onKey: spec.onKey,
    playSafe: spec.playSafe,
    redraw: (notice) => `${cursorUp(bodyHeight)}\r${bodyText(notice)}`,
    takesTurns: spec.takesTurns,
  });

  const { chosen, text } = spec.summary();
  const color = chosen ? chalk.cyan : chalk.dim;
  const columns = Math.min(firstColumns, columnsOf(output));

  if (questionWidth + widthOf(` › ${text}`) <= columns) {
    output.write(
      `${cursorUp(bodyHeight + 1)}\r${CLEAR_TO_SCREEN_END}${questionLine} › ${color(text)}\n${SHOW_CURSOR}`
    );
  } else {
    output.write(
      `${cursorUp(bodyHeight)}\r${CLEAR_TO_SCREEN_END}  › ${color(clip(text, columns - widthOf("  › ")))}\n${SHOW_CURSOR}`
    );
  }
};

// Enter counts once Yes is on screen. Over a slow line that takes a moment, and
// only the screen can tell when.
const HOW_TO_SAY_YES = "To say yes, press y, then Enter after Yes is marked.";
const YES_IS_MARKED = "Yes is marked. Press Enter to confirm it.";

const YES_KEYS = new Set(["y", "Y"]);
const NO_KEYS = new Set(["n", "N", "backspace"]);

/**
 * Asks a question that only `y` and then Enter says yes to. Every other key
 * leaves the answer at No or puts it back there.
 */
export const askConfirm = async (
  question: string,
  terminal: QuestionTerminal
): Promise<boolean> => {
  let value = false;

  await runPrompt(terminal, {
    body: (columns) => [
      `${value ? chalk.cyan("❯ ") : "  "}${value ? chalk.cyan.bold("Yes") : chalk.dim("Yes")}`,
      `${value ? "  " : chalk.cyan("❯ ")}${value ? chalk.dim("No") : chalk.cyan.bold("No")}`,
      `  ${chalk.dim(clip(value ? YES_IS_MARKED : HOW_TO_SAY_YES, columns - 2))}`,
    ],
    hint: "Press y or n, then Enter.",
    isSafe: () => !value,
    onKey: (key) => {
      value = YES_KEYS.has(key);

      return value || NO_KEYS.has(key) ? "changed" : "refused";
    },
    playSafe: () => {
      value = false;
    },
    question,
    summary: () => ({ chosen: value, text: value ? "Yes" : "No" }),
    takesTurns: true,
  });

  return value;
};

// How far a key moves in a list.
const STEPS = new Map([
  ["down", 1],
  ["j", 1],
  ["k", -1],
  ["up", -1],
]);

const IGNORED_IN_LISTS = new Set(["backspace", "left", "right"]);

const resultInList = (key: string): KeyResult =>
  IGNORED_IN_LISTS.has(key) ? "ignored" : "refused";

/** Asks for one of `options`. The last one has to set nothing off. */
export const askSelect = async (
  question: string,
  options: string[],
  terminal: QuestionTerminal
): Promise<number> => {
  const safeIndex = options.length - 1;
  let index = 0;

  await runPrompt(terminal, {
    body: (columns) =>
      options.map((option, i) => {
        const text = clip(option, columns - widthOf("❯ "));

        return i === index
          ? `${chalk.cyan("❯ ")}${chalk.cyan.bold(text)}`
          : `  ${chalk.dim(text)}`;
      }),
    hint: "Use the arrow keys, then Enter.",
    isSafe: () => index === safeIndex,
    onKey: (key) => {
      const step = STEPS.get(key);

      if (step === undefined) {
        return resultInList(key);
      }

      index = (index + step + options.length) % options.length;

      return "changed";
    },
    playSafe: () => {
      index = safeIndex;
    },
    question,
    summary: () => ({ chosen: true, text: options[index] }),
    takesTurns: false,
  });

  return index;
};

export const askMultiSelect = async (
  question: string,
  options: MultiSelectOption[],
  terminal: QuestionTerminal
): Promise<number[]> => {
  let index = 0;
  let selected = options.map((option) => option.selected);

  await runPrompt(terminal, {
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
    hint: "Use the arrow keys and space, then Enter.",
    isSafe: () => !selected.includes(true),
    onKey: (key) => {
      const step = STEPS.get(key);

      if (step !== undefined) {
        index = (index + step + options.length) % options.length;

        return "changed";
      }

      if (key === " ") {
        selected[index] = !selected[index];

        return "changed";
      }

      return resultInList(key);
    },
    playSafe: () => {
      selected = selected.map(() => false);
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
    takesTurns: false,
  });

  return options.flatMap((_, i) => (selected[i] ? [i] : []));
};

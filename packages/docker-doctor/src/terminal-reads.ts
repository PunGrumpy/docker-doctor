const ESCAPE = "\u001B";

const MARK = new RegExp(`${ESCAPE}\\[20(?<which>[01])~`, "gu");

// Shift-F3 sends what a cursor in row 1 and column 2 would, and other modifiers
// go up to column 16. The cursor is never put there, so those are keys.
export const CELLS_THAT_LOOK_LIKE_KEYS = 16;

const CURSOR_POSITION = new RegExp(
  `${ESCAPE}\\[(?!1;(?:[1-9]|1[0-6])R)(?<row>\\d+);(?<column>\\d+)R`,
  "gu"
);

// The end of a read that may be the start of a longer sequence.
const UNFINISHED = new RegExp(`${ESCAPE}(?:\\[[\\d;]{0,16})?$`, "u");

// In a paste an answer can come between two parts of the end mark, and both can
// be cut. Escape is no key there, so two of them can wait.
const UNFINISHED_IN_PASTE = new RegExp(
  `(?:${ESCAPE}(?:\\[[\\d;]{0,16})?){1,2}$`,
  "u"
);

export interface CursorPosition {
  readonly column: number;
  readonly row: number;
}

export interface TerminalRead {
  // The Escape that ended the read before this one starts a longer sequence.
  readonly continuesEscape: boolean;
  // Some of the read lies in a paste.
  readonly pasted: boolean;
  // Where the cursor is, for each time the read says so.
  readonly replies: readonly CursorPosition[];
  // What is left once the pastes and the answers are taken out.
  readonly typed: string;
  readonly typedBeforeAnswer: boolean;
}

export interface ReadParser {
  readonly isPasting: () => boolean;
  readonly parse: (chunk: string) => TerminalRead;
}

interface Answer extends CursorPosition {
  // How much text came before it.
  readonly at: number;
}

// Answers can come in the middle of a paste, and even of its marks.
const takeAnswersOut = (text: string) => {
  const answers: Answer[] = [];
  let rest = "";
  let at = 0;

  for (const match of text.matchAll(CURSOR_POSITION)) {
    rest += text.slice(at, match.index);
    at = match.index + match[0].length;
    answers.push({
      at: rest.length,
      column: Number(match.groups?.column),
      row: Number(match.groups?.row),
    });
  }

  return { answers, rest: rest + text.slice(at) };
};

/**
 * Splits what the terminal sends into pastes, answers and keys. It keeps its
 * place between two reads, because a read can end in the middle of a mark.
 */
export const createReadParser = (): ReadParser => {
  let pasting = false;
  let carried = "";

  const parse = (chunk: string): TerminalRead => {
    const all = carried + chunk;
    const { answers, rest: text } = takeAnswersOut(all);
    const outside: Answer[] = [];
    let typed = "";
    let pasted = pasting;
    let at = 0;

    // Everything up to `end`, which the mark there does not change.
    const pass = (end: number, next: number): void => {
      if (!pasting) {
        typed += text.slice(at, end);
        outside.push(...answers.filter((a) => a.at >= at && a.at < next));
      }

      at = next;
    };

    for (const match of text.matchAll(MARK)) {
      pass(match.index, match.index + match[0].length);
      pasting = match.groups?.which === "0";
      pasted = true;
    }

    const unfinished = pasting ? UNFINISHED_IN_PASTE : UNFINISHED;
    const tail = unfinished.exec(text.slice(at))?.[0] ?? "";

    // A lone Escape is a key. It is carried as well, because it may turn out
    // to be the start of a mark.
    const startsAnswer = all.search(CURSOR_POSITION) === 0;

    const startsSequence =
      startsAnswer ||
      text.search(MARK) === 0 ||
      (tail === text && tail !== ESCAPE);

    const continuesEscape = carried === ESCAPE && startsSequence;

    if (carried === ESCAPE && !continuesEscape && at === 0) {
      at = 1;
    }

    const alreadyRead = startsAnswer ? 0 : carried.length;

    pass(
      Math.max(at, text.length - (tail === ESCAPE ? 0 : tail.length)),
      Infinity
    );
    carried = tail;

    return {
      continuesEscape,
      pasted,
      replies: answers,
      typed,
      typedBeforeAnswer: (outside.at(-1)?.at ?? 0) > alreadyRead,
    };
  };

  return { isPasting: () => pasting, parse };
};

const NAMED_KEYS = new Map([
  ["\r", "enter"],
  ["\u0004", "end of input"],
  ["\b", "backspace"],
  ["\u007F", "backspace"],
  [ESCAPE, "escape"],
  [`${ESCAPE}${ESCAPE}`, "escape"],
  [`${ESCAPE}[A`, "up"],
  [`${ESCAPE}[B`, "down"],
  [`${ESCAPE}[C`, "right"],
  [`${ESCAPE}[D`, "left"],
  [`${ESCAPE}OA`, "up"],
  [`${ESCAPE}OB`, "down"],
  [`${ESCAPE}OC`, "right"],
  [`${ESCAPE}OD`, "left"],
]);

const ONE_CHARACTER = /^.$/su;

export const isCharacter = (key: string): boolean => ONE_CHARACTER.test(key);

const ANY_SEQUENCE = new RegExp(
  `${ESCAPE}(?:\\[[0-?]*[ -/]*[@-~]|O.|[^\\[O])`,
  "gsu"
);

// A line feed comes only from a terminal that is not in raw mode any more.
const CONTROL_KEY = /^[^\P{Cc}\n]$/u;

// Whether it holds nothing but keys that no question has a use for, such as
// Tab, Delete or F1, or a report that the window lost the focus.
const isUnknown = (typed: string): boolean =>
  CONTROL_KEY.test(typed) ||
  (typed !== "" &&
    typed.replaceAll(ANY_SEQUENCE, (sequence) =>
      NAMED_KEYS.has(sequence) ? sequence : ""
    ) === "");

/**
 * The key a read stands for, or null when it holds more than one. A key that
 * writes a character is named by that character.
 */
export const keyOf = (typed: string): string | null => {
  const named = NAMED_KEYS.get(typed);

  if (named !== undefined) {
    return named;
  }

  if (isUnknown(typed)) {
    return "unknown";
  }

  return isCharacter(typed) ? typed : null;
};

// Any character but the ones that answer some question.
const NO_ANSWER = /[^ jkny\p{Cc}]/iu;

/**
 * Whether what was thrown away leaves a line open that is no answer. The rest
 * of a paste may follow, and the `y` in `why` is not a yes.
 */
export const leavesLineOpen = (typed: string, wasOpen: boolean): boolean => {
  const lastLine = typed
    .replaceAll(ANY_SEQUENCE, "")
    .replaceAll("\n", "\r")
    .split("\r");

  return (
    NO_ANSWER.test(lastLine.at(-1) ?? "") || (wasOpen && lastLine.length === 1)
  );
};

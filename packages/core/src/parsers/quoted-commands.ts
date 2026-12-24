interface TextPart {
  end: number;
  start: number;
}

export interface QuotedCommand extends TextPart {
  /** The commands that the strings of this one hold. */
  inner: TextPart[];
}

interface OpenPart {
  closing: string;
  isInString: boolean;
  start: number;
}

interface ClosedPart extends TextPart {
  isCommand: boolean;
  isString: boolean;
}

// The next mark in a part, and what closes the part that a mark opens. An escaped
// character opens none, and a string in single quotes is one mark.
interface Marks {
  closing: ReadonlyMap<string, string>;
  regex: RegExp;
}

/**
 * An array of strings up to the end of the first one. A `[` in front of a string
 * that holds a command, as in `[ "$(cut -d "," file)" = a ]`, is a test of a shell.
 */
export const ARRAY_START = String.raw`\[\s*"(?:[^"$\\\x60]|\\.|\$(?!\())*"(?=\s*[,\]])`;

// The strings of an array have escapes that are no part of a command in them, so
// the array is one mark here and its strings are read apart.
const ARRAY = String.raw`${ARRAY_START}(?:\s*,\s*"(?:[^"\\]|\\.)*")*`;

const TEXT_MARKS: Marks = {
  closing: new Map([['"', '"']]),
  regex: new RegExp(String.raw`\\.|'[^']*'|${ARRAY}|"`, "gsu"),
};

const CASE_END = "esac";

// A word `case` where no command can start is an argument.
const CASE = String.raw`case(?=\s)(?<=(?:[\n;&|(){}!\x60]|\b(?:if|then|elif|else|while|until|do|coproc(?:\s+\w+)?|time(?:\s+-p)?(?:\s+--)?)\s)\s*case)`;

// The bracket behind a pattern of a `case` closes nothing, and neither does one
// in `${NAME%)}`. Without an `esac` behind it, `case` is an ordinary word.
const COMMAND_MARKS: Marks = {
  closing: new Map([
    ['"', '"'],
    ["(", ")"],
    ["${", "}"],
    ["case", CASE_END],
  ]),
  regex: new RegExp(
    String.raw`\\.|'[^']*'|["\x60()]|\$\{|${CASE}|(?<![^\s;&|()\x60])esac(?![^\s;&|()<>\x60])`,
    "gsu"
  ),
};

const PARAMETER_MARKS: Marks = {
  closing: new Map([
    ['"', '"'],
    ["$(", ")"],
    ["${", "}"],
  ]),
  regex: /\\.|'[^']*'|["}]|\$[({]/gsu,
};

const STRING_MARKS: Marks = {
  closing: new Map([
    ["$(", ")"],
    ["`", "`"],
  ]),
  regex: /\\.|["`]|\$\(/gsu,
};

const marksOf = (part: OpenPart | undefined): Marks => {
  switch (part?.closing) {
    case undefined: {
      return TEXT_MARKS;
    }

    case '"': {
      return STRING_MARKS;
    }

    case "}": {
      return PARAMETER_MARKS;
    }

    default: {
      return COMMAND_MARKS;
    }
  }
};

// The strings of a text and the commands in them, each behind those that it
// holds. A string that never closes is none, and neither is what follows it.
const findClosedParts = (text: string): ClosedPart[] => {
  const closed: ClosedPart[] = [];
  const open: OpenPart[] = [];
  const lastCaseEnd = text.lastIndexOf(CASE_END);
  let at = 0;

  while (at < text.length) {
    const part = open.at(-1);
    const { closing, regex } = marksOf(part);

    regex.lastIndex = at;

    const match = regex.exec(text);

    if (match === null) {
      break;
    }

    const [mark] = match;
    const opened = closing.get(mark);

    at = regex.lastIndex;

    if (mark.startsWith("'")) {
      closed.push({
        end: at,
        isCommand: false,
        isString: true,
        start: match.index,
      });
    } else if (part?.closing === mark) {
      open.pop();
      closed.push({
        end: match.index,
        isCommand: part.isInString,
        isString: mark === '"',
        start: part.start,
      });
    } else if (
      opened !== undefined &&
      (opened !== CASE_END || at < lastCaseEnd)
    ) {
      open.push({
        closing: opened,
        isInString: part?.closing === '"',
        start: at,
      });
    }
  }

  const [first] = open;

  return first === undefined
    ? closed
    : closed.filter(({ start }) => start < first.start);
};

/**
 * The commands of a shell text. The first is the text itself. The others stand
 * in double quotes and have strings of their own, as in
 * `"$(curl "<url>" -o file)"`.
 */
export const findQuotedCommands = (text: string): QuotedCommand[] => {
  const commands: QuotedCommand[] = [];
  const loose: QuotedCommand[] = [];
  let lastString = -1;

  for (const { end, isCommand, isString, start } of findClosedParts(text)) {
    if (isString) {
      lastString = start;
    } else if (isCommand && lastString > start) {
      const first = loose.findLastIndex((command) => command.start < start) + 1;
      const command = { end, inner: loose.splice(first), start };

      commands.push(command);
      loose.push(command);
    }
  }

  return [{ end: text.length, inner: loose, start: 0 }, ...commands];
};

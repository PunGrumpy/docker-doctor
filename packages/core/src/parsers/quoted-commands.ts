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

const TEXT_MARKS: Marks = {
  closing: new Map([['"', '"']]),
  regex: /\\.|'[^']*'|"/gsu,
};

const COMMAND_MARKS: Marks = {
  closing: new Map([
    ['"', '"'],
    ["(", ")"],
  ]),
  regex: /\\.|'[^']*'|["`()]/gsu,
};

const STRING_MARKS: Marks = {
  closing: new Map([
    ["$(", ")"],
    ["`", "`"],
  ]),
  regex: /\\.|["`]|\$\(/gsu,
};

const marksOf = (part: OpenPart | undefined): Marks => {
  if (part === undefined) {
    return TEXT_MARKS;
  }

  return part.closing === '"' ? STRING_MARKS : COMMAND_MARKS;
};

// The strings of a text and the commands in them, each behind those that it
// holds. A string that never closes is none, and neither is what follows it.
const findClosedParts = (text: string): ClosedPart[] => {
  const closed: ClosedPart[] = [];
  const open: OpenPart[] = [];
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
    } else if (opened !== undefined) {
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

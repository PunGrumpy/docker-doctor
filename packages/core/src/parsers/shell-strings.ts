export interface ShellString {
  end: number;
  start: number;
}

type FindEnd = (text: string, start: number) => number;

const MARK_RE = /\\.|["']/gsu;
const MARK_IN_DOUBLE_QUOTES_RE = /\\.|"/gsu;

// An apostrophe between two strings in single quotes, `'\''` or `'"'"'`.
const APOSTROPHE_RE = /'(?:\\'|"'")'/uy;

/**
 * Where the string that opens at `start` ends, behind its closing quote. -1
 * when it never closes.
 */
export const findStringEnd: FindEnd = (text, start) => {
  if (text[start] === "'") {
    const close = text.indexOf("'", start + 1);

    return close === -1 ? -1 : close + 1;
  }

  MARK_IN_DOUBLE_QUOTES_RE.lastIndex = start + 1;

  let mark = MARK_IN_DOUBLE_QUOTES_RE.exec(text);

  while (mark !== null && mark[0] !== '"') {
    mark = MARK_IN_DOUBLE_QUOTES_RE.exec(text);
  }

  return mark === null ? -1 : MARK_IN_DOUBLE_QUOTES_RE.lastIndex;
};

/**
 * The same for a command that stands in quotes. To the outer shell `'a'\''b'`
 * is two strings, but the command in them reads `a'b`.
 */
export const findCommandStringEnd: FindEnd = (text, start) => {
  let end = findStringEnd(text, start);

  while (text[start] === "'" && end !== -1) {
    APOSTROPHE_RE.lastIndex = end - 1;

    const close = APOSTROPHE_RE.test(text)
      ? text.indexOf("'", APOSTROPHE_RE.lastIndex)
      : -1;

    if (close === -1) {
      break;
    }

    end = close + 1;
  }

  return end;
};

/**
 * The strings of a shell text. An escaped character counts as one, so an
 * escaped quote opens none.
 */
export const findShellStrings = (
  text: string,
  findEnd: FindEnd = findStringEnd
): ShellString[] => {
  const strings: ShellString[] = [];

  MARK_RE.lastIndex = 0;

  let mark = MARK_RE.exec(text);

  while (mark !== null) {
    const { 0: character, index: start } = mark;

    const end = character.startsWith("\\")
      ? MARK_RE.lastIndex
      : findEnd(text, start);

    if (end !== -1) {
      strings.push({ end, start });
      MARK_RE.lastIndex = end;
    }

    mark = MARK_RE.exec(text);
  }

  return strings;
};

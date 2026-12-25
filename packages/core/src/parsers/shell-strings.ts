export interface ShellString {
  end: number;
  start: number;
}

type FindEnd = (text: string, start: number, limit: number) => number;

// A `#` at the start of a word opens a comment.
const MARK_RE = /\\.|["']|(?<![^\s;&|()])#/gsu;
const MARK_IN_DOUBLE_QUOTES_RE = /\\.|"/gsu;

// An apostrophe between two strings in single quotes, `'\''` or `'"'"'`.
const APOSTROPHE_RE = /'(?:\\'|"'")'/uy;

/**
 * Where the string that opens at `start` ends, behind its closing quote. -1
 * when it does not close in front of `limit`.
 */
const findStringEnd: FindEnd = (text, start, limit) => {
  if (text[start] === "'") {
    const close = text.indexOf("'", start + 1);

    return close < limit && close !== -1 ? close + 1 : -1;
  }

  MARK_IN_DOUBLE_QUOTES_RE.lastIndex = start + 1;

  let mark = MARK_IN_DOUBLE_QUOTES_RE.exec(text);

  while (mark !== null && mark[0] !== '"') {
    mark = MARK_IN_DOUBLE_QUOTES_RE.exec(text);
  }

  return mark !== null && mark.index < limit ? mark.index + 1 : -1;
};

/**
 * The same for a command that stands in quotes. To the outer shell `'a'\''b'`
 * is two strings, but the command in them reads `a'b`.
 */
export const findCommandStringEnd: FindEnd = (text, start, limit) => {
  let end = findStringEnd(text, start, limit);

  while (text[start] === "'" && end !== -1) {
    APOSTROPHE_RE.lastIndex = end - 1;

    const close = APOSTROPHE_RE.test(text)
      ? text.indexOf("'", APOSTROPHE_RE.lastIndex)
      : -1;

    if (close === -1 || close >= limit) {
      break;
    }

    end = close + 1;
  }

  return end;
};

/**
 * The strings of a shell text. An escaped character counts as one, so an
 * escaped quote opens none. The quote in `# don't` pairs up with none behind
 * the comment.
 */
export const findShellStrings = (
  text: string,
  findEnd: FindEnd = findStringEnd
): ShellString[] => {
  const strings: ShellString[] = [];
  let commentEnd = 0;

  MARK_RE.lastIndex = 0;

  let mark = MARK_RE.exec(text);

  while (mark !== null) {
    const { 0: character, index: start } = mark;
    const isInComment = start < commentEnd;
    let end = -1;

    if (character.startsWith("\\")) {
      end = MARK_RE.lastIndex;
    } else if (character !== "#") {
      end = findEnd(text, start, isInComment ? commentEnd : text.length);
    } else if (!isInComment) {
      const lineEnd = text.indexOf("\n", start);

      commentEnd = lineEnd === -1 ? text.length : lineEnd;
    }

    if (end !== -1) {
      strings.push({ end, start });
      MARK_RE.lastIndex = end;
    }

    mark = MARK_RE.exec(text);
  }

  return strings;
};

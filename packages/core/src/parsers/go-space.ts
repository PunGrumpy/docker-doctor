// BuildKit trims and splits at what Go's unicode.IsSpace accepts. Unlike `\s`
// and trim(), that has U+0085 and not U+FEFF.
export const GO_SPACE_RE = /\p{White_Space}/u;

const isGoSpace = (char: string): boolean => GO_SPACE_RE.test(char);

/**
 * Puts a vertical tab where the text has U+0085, so that `\s` finds the blank.
 * BuildKit treats the two alike in the arguments of an instruction.
 */
export const replaceNextLine = (text: string): string =>
  text.replaceAll("\u0085", "\v");

export const trimStartGoSpace = (text: string): string => {
  let start = 0;

  while (start < text.length && isGoSpace(text[start])) {
    start += 1;
  }

  return text.slice(start);
};

export const trimGoSpace = (text: string): string => {
  const trimmed = trimStartGoSpace(text);
  let end = trimmed.length;

  while (end > 0 && isGoSpace(trimmed[end - 1])) {
    end -= 1;
  }

  return trimmed.slice(0, end);
};

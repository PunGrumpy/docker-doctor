// BuildKit trims and splits at what Go's unicode.IsSpace accepts. Unlike `\s`
// and trim(), that has U+0085 and not U+FEFF.
export const GO_SPACE_RE = /\p{White_Space}/u;

const isGoSpace = (char: string): boolean => GO_SPACE_RE.test(char);

export const trimGoSpace = (text: string): string => {
  let start = 0;
  let end = text.length;

  while (start < end && isGoSpace(text[start])) {
    start += 1;
  }

  while (end > start && isGoSpace(text[end - 1])) {
    end -= 1;
  }

  return text.slice(start, end);
};

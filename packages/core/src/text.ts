export const hasText = (value: string | null | undefined): value is string =>
  value !== undefined && value !== null && value !== "";

/**
 * Every match of a global pattern. `matchAll` copies the pattern first, which
 * costs more than the search itself on a short text that has no match.
 */
export const findMatches = (
  text: string,
  pattern: RegExp
): RegExpExecArray[] =>
  text.search(pattern) === -1 ? [] : [...text.matchAll(pattern)];

/**
 * `text.includes(part)` in linear time (Knuth, Morris and Pratt). The one of V8 compares
 * a long part again at each place when it repeats one sign.
 */
export const includesText = (text: string, part: string): boolean => {
  // How much of the start of `part` ends at each of its places.
  const borders = new Uint32Array(part.length);

  const grow = (matched: number, sign: string | undefined): number => {
    let length = matched;

    while (length > 0 && part[length] !== sign) {
      length = borders[length - 1] ?? 0;
    }

    return part[length] === sign ? length + 1 : 0;
  };

  for (let at = 1; at < part.length; at += 1) {
    borders[at] = grow(borders[at - 1] ?? 0, part[at]);
  }

  let matched = 0;

  for (let at = 0; at < text.length && matched < part.length; at += 1) {
    matched = grow(matched, text[at]);
  }

  return matched === part.length;
};

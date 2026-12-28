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

/**
 * What was made for a text before. A process that scans many projects must not keep
 * their texts, so it starts over when the texts it holds are longer than `limit`.
 */
export class TextMemo<T> {
  readonly #limit: number;
  readonly #values = new Map<string, T>();
  #held = 0;

  constructor(limit: number) {
    this.#limit = limit;
  }

  get(text: string, make: (text: string) => T): T {
    const known = this.#values.get(text);

    if (known !== undefined) {
      return known;
    }

    const value = make(text);

    if (this.#held + text.length > this.#limit) {
      this.#values.clear();
      this.#held = 0;
    }

    this.#values.set(text, value);
    this.#held += text.length;

    return value;
  }
}

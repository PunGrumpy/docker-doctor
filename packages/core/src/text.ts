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

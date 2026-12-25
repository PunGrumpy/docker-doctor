// The patterns of `${NAME#pattern}`, `${NAME%pattern}` and
// `${NAME/pattern/text}`, as `convertShellPatternToRegex` reads them in
// BuildKit's frontend/dockerfile/shell/lex.go: `*` is any text, `?` any
// character, and a backslash makes either of them plain. They are matched
// without a regex, since one built from the text of a file can backtrack.

// One character to match. Null stands for any.
type Segment = readonly (string | null)[];

interface Span {
  end: number;
  start: number;
}

const ESCAPABLE = new Set(["*", "?", "\\"]);

// The text between the `*`s. Null when BuildKit refuses the pattern.
const readPattern = (pattern: string): Segment[] | null => {
  const segments: (string | null)[][] = [[]];
  let index = 0;

  while (index < pattern.length) {
    const char = pattern[index];
    const next = pattern[index + 1] ?? "";

    index += 1;

    if (char === "*") {
      segments.push([]);
    } else if (char === "?") {
      segments.at(-1)?.push(null);
    } else if (char !== "\\") {
      segments.at(-1)?.push(char);
    } else if (ESCAPABLE.has(next)) {
      segments.at(-1)?.push(next);
      index += 1;
    } else if (next !== "}" && next !== "/") {
      return null;
    }
  }

  return segments;
};

const matchesAt = (value: string, segment: Segment, at: number): boolean =>
  at + segment.length <= value.length &&
  segment.every((char, index) => char === null || char === value[at + index]);

const findFirst = (value: string, segment: Segment, from: number): number => {
  for (let at = from; at + segment.length <= value.length; at += 1) {
    if (matchesAt(value, segment, at)) {
      return at;
    }
  }

  return -1;
};

const findLast = (value: string, segment: Segment, from: number): number => {
  for (let at = value.length - segment.length; at >= from; at -= 1) {
    if (matchesAt(value, segment, at)) {
      return at;
    }
  }

  return -1;
};

// Each part is found as early as it can be, so the ones behind it have the most
// room. Only the last one decides how long the match is.
const findSpan = (
  value: string,
  [first = [], ...rest]: readonly Segment[],
  start: number,
  isLongest: boolean
): Span | null => {
  if (start === -1) {
    return null;
  }

  let end = start + first.length;

  for (const [index, segment] of rest.entries()) {
    const find = isLongest && index === rest.length - 1 ? findLast : findFirst;

    const at = find(value, segment, end);

    if (at === -1) {
      return null;
    }

    end = at + segment.length;
  }

  return { end, start };
};

const withoutLead = (
  value: string,
  segments: readonly Segment[],
  isLongest: boolean
): string => {
  const start = matchesAt(value, segments[0] ?? [], 0) ? 0 : -1;

  return value.slice(findSpan(value, segments, start, isLongest)?.end ?? 0);
};

const reverse = (text: string): string => text.split("").toReversed().join("");

/** `${NAME#pattern}`, or `##` with `isLongest`. */
export const stripPrefix = (
  value: string,
  pattern: string,
  isLongest: boolean
): string | null => {
  const segments = readPattern(pattern);

  return segments === null ? null : withoutLead(value, segments, isLongest);
};

/** `${NAME%pattern}`, or `%%` with `isLongest`. */
export const stripSuffix = (
  value: string,
  pattern: string,
  isLongest: boolean
): string | null => {
  const segments = readPattern(pattern)
    ?.map((segment) => segment.toReversed())
    .toReversed();

  return segments === undefined
    ? null
    : reverse(withoutLead(reverse(value), segments, isLongest));
};

/** `${NAME/pattern/text}`. */
export const replaceFirst = (
  value: string,
  pattern: string,
  text: string
): string | null => {
  const segments = readPattern(pattern);

  if (segments === null) {
    return null;
  }

  const start = findFirst(value, segments[0] ?? [], 0);
  const span = findSpan(value, segments, start, true);

  return span === null
    ? value
    : value.slice(0, span.start) + text + value.slice(span.end);
};

/**
 * `${NAME//pattern/text}`. Null for a text with a `$`, which Go reads as a
 * group, for a pattern without a character, and past `limit` characters.
 */
export const replaceEvery = (
  value: string,
  pattern: string,
  text: string,
  limit: number
): string | null => {
  const segments = readPattern(pattern);

  if (pattern === "" && text === "") {
    return value;
  }

  if (segments === null || pattern === "" || text.includes("$")) {
    return null;
  }

  let replaced = "";
  let at = 0;

  do {
    const start = findFirst(value, segments[0] ?? [], at);
    const span = findSpan(value, segments, start, true);

    if (span === null) {
      break;
    }

    replaced += value.slice(at, span.start) + text;
    at = span.end;
  } while (at < value.length && replaced.length <= limit);

  return replaced.length > limit ? null : replaced + value.slice(at);
};

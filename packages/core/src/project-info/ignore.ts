const GLOB_SPECIALS_RE = /[.+^${}()|[\]\\]/gu;

/**
 * Compiles one glob pattern from `ignore.files` to a RegExp over
 * POSIX-style relative paths. Supported syntax is the subset the docs
 * promise: `**` crosses directory separators (`**` followed by `/` matches
 * zero or more whole segments), `*` and `?` stay within one segment.
 * Brace expansion and character classes are not supported.
 */
const globToRegExp = (pattern: string): RegExp => {
  let source = "^";
  let index = 0;

  while (index < pattern.length) {
    const char = pattern[index];

    if (char === "*") {
      if (pattern[index + 1] === "*") {
        if (pattern[index + 2] === "/") {
          source += "(?:[^/]*/)*";
          index += 3;

          // `**/**/` matches what `**/` does. Stacked repeats of the same
          // group would backtrack in polynomial time of the path depth.
          while (pattern.startsWith("**/", index)) {
            index += 3;
          }
        } else {
          source += ".*";
          index += 2;
        }
      } else {
        source += "[^/]*";
        index += 1;
      }
    } else if (char === "?") {
      source += "[^/]";
      index += 1;
    } else {
      source += char.replace(GLOB_SPECIALS_RE, String.raw`\$&`);
      index += 1;
    }
  }

  return new RegExp(`${source}$`, "u");
};

const GLOB_TOKEN_RE = /(?:\*\*\/)+|\*\*|[*?]|[^*?]+/gu;
const GLOB_WILDCARD_RE = /^[*?]/u;
const LINE_BREAK_RE = /[\n\r\u2028\u2029]/u;

// The code point behind the last one that takes one place in a string.
const TWO_PLACES = 0x1_00_00;

const isWide = (path: string, at: number): boolean =>
  (path.codePointAt(at) ?? 0) >= TWO_PLACES;

// Whether a place stands between the two halves of one character.
const isInsideCharacter = (path: string, at: number): boolean =>
  at > 0 && isWide(path, at - 1);

// The place behind a `?` or a text at this one, or -1 without a match.
const endOf = (token: string, path: string, at: number): number => {
  if (token === "?") {
    const width = isWide(path, at) ? 2 : 1;

    return at === path.length || path[at] === "/" ? -1 : at + width;
  }

  const end = at + token.length;

  return path.startsWith(token, at) && !isInsideCharacter(path, end) ? end : -1;
};

// What a wildcard can take in one more of.
const takes = (token: string, character: string): boolean =>
  token === "**" ? !LINE_BREAK_RE.test(character) : character !== "/";

// The places in the path where a token can end, for those where it can start.
// A place is marked with a 1.
const advance = (
  token: string,
  path: string,
  starts: Uint8Array
): Uint8Array => {
  const ends = new Uint8Array(starts.length);
  const isDeep = token.startsWith("**/");
  const isRun = token.startsWith("*");
  let isOpen = false;

  for (
    let at = starts.indexOf(1);
    at !== -1 && at < starts.length;
    at = isRun ? at + 1 : starts.indexOf(1, at + 1)
  ) {
    if (!isRun) {
      const end = endOf(token, path, at);

      if (end !== -1) {
        ends[end] = 1;
      }
    } else if (isDeep) {
      ends[at] = path[at - 1] === "/" ? 1 : starts[at];
    } else {
      isOpen = starts[at] === 1 || (isOpen && takes(token, path[at - 1]));
      ends[at] = isOpen && !isInsideCharacter(path, at) ? 1 : 0;
    }
  }

  return ends;
};

/**
 * The same match in time linear in the length of the path. It keeps each place
 * that the pattern can have reached, where a RegExp tries them one after the
 * other: `*a*a*a*a*b` took it seconds on one long name. Most paths lack a text
 * of the pattern, so that is looked at first.
 */
const matchByPlaces = (pattern: string): ((path: string) => boolean) => {
  const tokens: string[] = pattern.match(GLOB_TOKEN_RE) ?? [];
  const texts = tokens.filter((token) => !GLOB_WILDCARD_RE.test(token));

  return (path) => {
    if (!texts.every((text) => path.includes(text))) {
      return false;
    }

    let places: Uint8Array = new Uint8Array(path.length + 1);
    places[0] = 1;

    for (const token of tokens) {
      places = advance(token, path, places);
    }

    return places[path.length] === 1;
  };
};

const TWO_STARS_RE = /^[^*]*\*[^*]+\*[^*]*$/u;

// Whether a RegExp tries few enough places on any path. A `**` with more of the
// pattern behind it can end at many of them, and so can the first `*` of two in
// one segment.
const isCheapAsRegExp = (pattern: string): boolean => {
  const segments = pattern.split("/");
  const deep = segments.slice(0, -1).filter((segment) => segment === "**");
  const names = segments.filter((segment) => segment !== "**");
  const starred = names.filter((name) => name.split("*").length > 2);

  return (
    starred.length <= 1 &&
    starred.every((name) => TWO_STARS_RE.test(name)) &&
    deep.length + starred.length <= 2
  );
};

const compileGlob = (pattern: string): ((path: string) => boolean) => {
  if (!isCheapAsRegExp(pattern)) {
    return matchByPlaces(pattern);
  }

  const regexp = globToRegExp(pattern);

  return (path) => regexp.test(path);
};

const LEADING_ROOT_RE = /^(?:\.?\/)+/u;
const WILDCARD_RE = /[*?]/u;

/**
 * Returns the globs one `ignore.files` entry stands for, accepting the
 * spellings people bring from `.dockerignore` and `.gitignore`. A leading
 * `./` or `/` is dropped because patterns are already root-relative, and a
 * trailing `/` means the whole directory. A last segment with no wildcard
 * names a file or a directory, so it also covers everything under it.
 * `vendor`, `/vendor` and `./vendor` become `vendor` and `vendor/**`.
 */
export const expandIgnorePattern = (pattern: string): readonly string[] => {
  const rootRelative = pattern.replace(LEADING_ROOT_RE, "");

  if (rootRelative.endsWith("/")) {
    return [`${rootRelative}**`];
  }

  const lastSegment = rootRelative.slice(rootRelative.lastIndexOf("/") + 1);

  return WILDCARD_RE.test(lastSegment)
    ? [rootRelative]
    : [rootRelative, `${rootRelative}/**`];
};

/**
 * Builds a predicate over root-relative paths from `ignore.files`
 * patterns. Windows separators in the tested path are normalized to `/`
 * before matching, so patterns are always written POSIX-style.
 */
export const createIgnoreMatcher = (
  patterns?: readonly string[]
): ((relativePath: string) => boolean) => {
  if (!patterns || patterns.length === 0) {
    return () => false;
  }

  const globs = patterns.flatMap((pattern) =>
    expandIgnorePattern(pattern).map(compileGlob)
  );

  return (relativePath) => {
    const normalized = relativePath.replaceAll("\\", "/");

    return globs.some((matches) => matches(normalized));
  };
};

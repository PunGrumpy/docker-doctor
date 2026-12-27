const GLOB_PART_RE = /(?:\*\*\/)+|\*\*|[*?]|[^*?]+/gu;

// Every place from `start` that a run of characters `isPart` accepts can end.
const runEnds = (
  path: string,
  starts: readonly number[],
  isPart: (character: string) => boolean
): number[] => {
  const ends: number[] = [];
  let covered = -1;

  for (const start of starts) {
    if (start <= covered) {
      continue;
    }

    covered = start;
    ends.push(start);

    while (covered < path.length && isPart(path[covered])) {
      covered += 1;
      ends.push(covered);
    }
  }

  return ends;
};

// A character above this one takes two places in a string.
const LAST_SINGLE_UNIT = 0xff_ff;

const isInSegment = (character: string): boolean => character !== "/";

// The places in the path where a part of the glob can end, for the places it
// can start at. Both lists are in order and hold a place once.
const partEnds = (
  part: string,
  path: string,
  starts: readonly number[]
): number[] => {
  if (part.startsWith("**/")) {
    const ends = new Set(starts);

    for (
      let slash = path.indexOf("/", starts[0]);
      slash !== -1;
      slash = path.indexOf("/", slash + 1)
    ) {
      ends.add(slash + 1);
    }

    return [...ends].toSorted((left, right) => left - right);
  }

  if (part === "**") {
    return runEnds(path, starts, () => true);
  }

  if (part === "*") {
    return runEnds(path, starts, isInSegment);
  }

  if (part === "?") {
    return starts.flatMap((start) => {
      const character = path.codePointAt(start);

      return character === undefined || !isInSegment(path[start])
        ? []
        : [start + (character > LAST_SINGLE_UNIT ? 2 : 1)];
    });
  }

  return starts.flatMap((start) =>
    path.startsWith(part, start) ? [start + part.length] : []
  );
};

/**
 * Compiles one glob pattern from `ignore.files` to a predicate over
 * POSIX-style relative paths. Supported syntax is the subset the docs
 * promise: `**` crosses directory separators (`**` followed by `/` matches
 * zero or more whole segments), `*` and `?` stay within one segment.
 * Brace expansion and character classes are not supported.
 *
 * It keeps every place the pattern can have reached. A RegExp tries them one
 * after the other, and `*a*a*a*a*b` took it seconds on one long name.
 */
const compileGlob = (pattern: string): ((path: string) => boolean) => {
  const parts = pattern.match(GLOB_PART_RE) ?? [];

  return (path) => {
    let places = [0];

    for (const part of parts) {
      places = partEnds(part, path, places);

      if (places.length === 0) {
        return false;
      }
    }

    return places.at(-1) === path.length;
  };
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

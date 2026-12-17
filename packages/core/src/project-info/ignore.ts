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

  const regexps = patterns.flatMap((pattern) =>
    expandIgnorePattern(pattern).map(globToRegExp)
  );

  return (relativePath) => {
    const normalized = relativePath.replaceAll("\\", "/");

    return regexps.some((regexp) => regexp.test(normalized));
  };
};

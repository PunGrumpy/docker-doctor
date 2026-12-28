// The parts of `${NAME<operator><word>}` and `$NAME`, as compose-go names
// them (template/template.go).
const OPENING = /\$\{(?<name>[A-Za-z_]\w*)(?<operator>:?[-+?])?/uy;
const BARE = /\$(?<name>[A-Za-z_]\w*)/uy;

interface Substitution {
  /** The braces of the word itself that are still open. */
  braces: number;
  name: string;
  operator: string;
  start: number;
  word: string;
}

// A shell always sets these two, so their default never applies.
const SHELL_DIRECTORIES = new Map([
  ["HOME", "~"],
  ["PWD", "."],
]);

const substitute = (
  name: string,
  operator: string,
  word: string,
  unknown: string
): string => {
  const directory = SHELL_DIRECTORIES.get(name);

  if (operator.endsWith("+")) {
    return directory === undefined ? unknown : word;
  }

  if (directory !== undefined) {
    return directory;
  }

  if (operator.endsWith("-")) {
    return word;
  }

  // Windows sets this one. Elsewhere it is empty, and then the default of
  // `${USERPROFILE:-$HOME}` names the same directory.
  return name === "USERPROFILE" ? "~" : unknown;
};

const BRACE_STEPS = new Map([
  ["{", 1],
  ["}", -1],
]);

const matchAt = (
  pattern: RegExp,
  text: string,
  index: number
): RegExpExecArray | null => {
  pattern.lastIndex = index;

  return pattern.exec(text);
};

/**
 * What stands for a variable: `operator` and `word` are those of
 * `${NAME<operator><word>}`, and `written` names the variable alone.
 */
type FillVariable = (
  name: string,
  operator: string,
  word: string,
  written: string
) => string;

/**
 * The text with each variable of Compose filled in, and `escapedDollar` for each
 * `$$`. Each character is read once.
 */
export const fillVariables = (
  text: string,
  fill: FillVariable,
  escapedDollar: "$" | "$$"
): string => {
  const open: Substitution[] = [];
  let resolved = "";
  let index = 0;

  const add = (part: string) => {
    const inner = open.at(-1);

    if (inner === undefined) {
      resolved += part;
    } else {
      inner.word += part;
    }
  };

  // Adds one character, or both of `$$`, which starts no variable, and tells
  // how many it read. A `}` can close the innermost variable.
  const addText = (at: number): number => {
    const part = text.startsWith("$$", at) ? "$$" : text.charAt(at);
    const inner = open.at(-1);

    if (part === "}" && inner?.braces === 0) {
      const { name, operator, word } = inner;
      open.pop();
      add(fill(name, operator, word, `\${${name}}`));

      return 1;
    }

    if (inner !== undefined) {
      inner.braces += BRACE_STEPS.get(part) ?? 0;
    }

    add(part === "$$" ? escapedDollar : part);

    return part.length;
  };

  while (index < text.length) {
    const dollar = text.charAt(index) === "$";
    const opening = dollar ? matchAt(OPENING, text, index) : null;
    const bare = dollar ? matchAt(BARE, text, index) : null;

    if (opening?.groups) {
      const { name = "", operator = "" } = opening.groups;
      open.push({ braces: 0, name, operator, start: index, word: "" });
      index += opening[0].length;
    } else if (bare?.groups) {
      add(fill(bare.groups.name ?? "", "", "", bare[0]));
      index += bare[0].length;
    } else {
      index += addText(index);
    }
  }

  // An unclosed `${` stops Compose, so the rest stays as written.
  const [unclosed] = open;

  return unclosed === undefined
    ? resolved
    : resolved + text.slice(unclosed.start);
};

const ESCAPED_DOLLAR = "$$";

/**
 * A host path with its variables filled in as far as the file says. `$HOME`
 * and `$PWD` become `~` and `.` in every form that requires or defaults them,
 * and any other variable takes its default. One without a default stays as
 * `${NAME}`, a name nobody can read from the file. It holds no `/`, so the
 * path keeps its other segments.
 */
export const resolveHostVariables = (text: string): string =>
  fillVariables(text, substitute, ESCAPED_DOLLAR);

const PLAIN_COLON_RE = /(?<!(?:^|:)[A-Za-z](?=:[\\/])):/gu;

// The colons that split an entry. The one of a Windows drive does not.
const countColons = (entry: string): number =>
  entry.match(PLAIN_COLON_RE)?.length ?? 0;

/**
 * An entry such as `HOST:CONTAINER` with its defaults in place, when one of them
 * holds a colon. Compose fills in the variables before it splits an entry, so in
 * `${BIND:-127.0.0.1:8080}:80` the default names two parts. The entry stays as
 * written when a value that only the environment knows is left in it, since that
 * one can hold a colon too.
 */
export const fillSplitDefaults = (entry: string): string => {
  if (!entry.includes("{")) {
    return entry;
  }

  const filled = resolveHostVariables(entry);
  const isSettled = !/[${]/u.test(filled.replaceAll(ESCAPED_DOLLAR, ""));
  const outside = fillVariables(entry, () => "", ESCAPED_DOLLAR);

  return isSettled && countColons(filled) > countColons(outside)
    ? filled
    : entry;
};

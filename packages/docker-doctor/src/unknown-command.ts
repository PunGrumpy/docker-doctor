import { closestMatch } from "@docker-doctor/core";

const HELP_FLAG = "--help";

// Words people type as a command that docker-doctor does not have. The value
// is what to type instead, or null when nothing maps onto it.
const NON_COMMANDS: ReadonlyMap<string, string | null> = new Map([
  ["check", null],
  ["config", null],
  ["explain", "rules explain"],
  ["fix", null],
  ["help", HELP_FLAG],
  ["init", null],
  ["lint", null],
  ["list", "rules list"],
  ["run", null],
  ["scan", null],
  ["setup", null],
  ["version", "--version"],
]);

const PATH_SYNTAX = /[\\/]|^[.~-]/u;

const unknownCommandMessage = (
  word: string,
  suggestion: string | undefined
): string => {
  // A suggestion that quotes its own argument goes without outer quotes.
  const quote = suggestion?.includes('"') === true ? "" : '"';

  const hint =
    suggestion === undefined
      ? ""
      : ` Did you mean ${quote}docker-doctor ${suggestion}${quote}?`;

  // The suggestion already is the pointer to --help.
  const pointer =
    suggestion === HELP_FLAG
      ? ""
      : " Run docker-doctor --help to see the commands.";

  return `Unknown command "${word}", and no directory has that name.${hint}${pointer}`;
};

// The positional argument is a directory to scan, so a mistyped command lands
// there and fails as "Directory not found". Called only for a path that does
// not exist, it recognizes a bare word that is a misspelled command or a
// common command docker-doctor lacks, and returns the message to print.
// Returns null for anything that reads as a path.
export const describeUnknownCommand = (
  word: string,
  commandNames: readonly string[]
): string | null => {
  if (PATH_SYNTAX.test(word)) {
    return null;
  }

  const redirect = NON_COMMANDS.get(word.toLowerCase());
  const suggestion = redirect ?? closestMatch(word, commandNames);

  if (suggestion === undefined && redirect === undefined) {
    return null;
  }

  return unknownCommandMessage(word, suggestion);
};

// Words that ask for a scan, which docker-doctor runs with no command.
const SCAN_WORDS = new Set(["check", "lint", "run", "scan"]);

// Commander answers these before it looks at the arguments.
const HELP_AND_VERSION_FLAGS = new Set(["-h", "--help", "-V", "--version"]);

const WHITESPACE = /\s/u;

// Commander rejects `docker-doctor scan .` as too many arguments before the
// scan can explain it, so this is checked on the raw arguments first. It
// leaves anything but a scan word and one directory to Commander. The
// caller makes sure no directory is named like the word. valueFlags are the
// flags whose next argument is their value, not a directory.
export const describeScanCommand = (
  args: readonly string[],
  valueFlags: ReadonlySet<string>
): string | null => {
  const [word, target, ...rest] = args;

  if (
    word === undefined ||
    !SCAN_WORDS.has(word.toLowerCase()) ||
    args.some((arg) => HELP_AND_VERSION_FLAGS.has(arg))
  ) {
    return null;
  }

  if (target === undefined || target === "" || target.startsWith("-")) {
    return null;
  }

  const hasSecondDirectory = rest.some(
    (arg, index) =>
      !arg.startsWith("-") && !(index > 0 && valueFlags.has(rest[index - 1]))
  );

  if (hasSecondDirectory) {
    return null;
  }

  return unknownCommandMessage(
    word,
    WHITESPACE.test(target) ? `"${target}"` : target
  );
};

import { trimGoSpace } from "./go-space";

interface BuilderFlags {
  // The flags and the command. A `--` stands between them only when the command
  // starts with `--` too.
  args: string;
  // What stands behind the flags.
  command: string;
  flags: string[];
}

// BuildKit reads the flags byte by byte. No blank outside ASCII ends one but
// U+0085 and U+00A0, whose first byte stays in the flag.
const BLANKS = new Set(["\t", "\n", "\v", "\f", "\r", " "]);
const FLAG_ENDS = new Set([...BLANKS, "\u0085", "\u00A0"]);

/**
 * Splits the flags from the arguments of an instruction. This follows
 * `extractBuilderFlags` in BuildKit's parser/split_command.go, where the escape
 * character takes the next character with it in single quotes too. BuildKit
 * reads every instruction this way, so the user of `USER -- root` is root.
 */
export const splitBuilderFlags = (
  text: string,
  escapeCharacter: string
): BuilderFlags => {
  const flags: string[] = [];
  let at = 0;

  const skipBlanks = (): void => {
    while (BLANKS.has(text[at])) {
      at += 1;
    }
  };

  skipBlanks();

  const start = at;
  let flagsEnd = at;

  while (text.startsWith("--", at)) {
    let flag = "";
    let quote = "";

    while (at < text.length && (quote !== "" || !FLAG_ENDS.has(text[at]))) {
      const char = text[at];
      const opensQuote = quote === "" && (char === "'" || char === '"');

      if (opensQuote || char === quote) {
        quote = opensQuote ? char : "";
      } else if (char === escapeCharacter) {
        at += 1;
        flag += text.charAt(at);
      } else {
        flag += char;
      }

      at += 1;
    }

    flag += BLANKS.has(text[at]) ? "" : text.charAt(at);

    if (flag === "--") {
      break;
    }

    flags.push(flag);
    at += 1;
    skipBlanks();
    flagsEnd = at;
  }

  const command = trimGoSpace(text.slice(at));
  const separator = command.startsWith("--") ? "-- " : "";

  return {
    args: text.slice(start, flagsEnd) + separator + command,
    command,
    flags,
  };
};

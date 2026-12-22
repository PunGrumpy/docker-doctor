import { trimGoSpace } from "./go-space";

interface BuilderFlags {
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
 * character takes the next character with it in single quotes too.
 */
export const splitBuilderFlags = (
  args: string,
  escapeCharacter: string
): BuilderFlags => {
  const flags: string[] = [];
  let at = 0;

  const skipBlanks = (): void => {
    while (BLANKS.has(args[at])) {
      at += 1;
    }
  };

  skipBlanks();

  while (args.startsWith("--", at)) {
    let flag = "";
    let quote = "";

    while (at < args.length && (quote !== "" || !FLAG_ENDS.has(args[at]))) {
      const char = args[at];
      const opensQuote = quote === "" && (char === "'" || char === '"');

      if (opensQuote || char === quote) {
        quote = opensQuote ? char : "";
      } else if (char === escapeCharacter) {
        at += 1;
        flag += args.charAt(at);
      } else {
        flag += char;
      }

      at += 1;
    }

    flag += BLANKS.has(args[at]) ? "" : args.charAt(at);

    if (flag === "--") {
      break;
    }

    flags.push(flag);
    at += 1;
    skipBlanks();
  }

  return { command: trimGoSpace(args.slice(at)), flags };
};

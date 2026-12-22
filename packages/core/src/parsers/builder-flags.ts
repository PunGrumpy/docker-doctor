import { trimGoSpace } from "./go-space";

interface BuilderFlags {
  // What stands behind the flags.
  command: string;
  flags: string[];
  // The flags as the text has them, up to the command or the `--` before it,
  // with a blank behind each letter that BuildKit takes for one.
  written: string;
}

interface Flag {
  end: number;
  flag: string;
  // The character that ends the flag, or nothing at the end of the text.
  last: string;
}

const BLANKS = new Set(["\t", "\n", "\v", "\f", "\r", " "]);

// BuildKit reads the flags byte by byte and takes these two for blanks as well.
// So a letter such as `à`, which is the bytes 0xC3 and 0xA0, ends a flag.
const BLANK_BYTES = new Set([0x85, 0xa0]);

const isAscii = (char: string): boolean => char <= "\u007F";

const endsFlag = (char: string): boolean =>
  isAscii(char)
    ? BLANKS.has(char)
    : Buffer.from(char).some((byte) => BLANK_BYTES.has(byte));

// Whether BuildKit finds nothing but blanks in the letter from its first one on.
// It starts the command at any other byte.
const endsInBlanks = (char: string): boolean => {
  const bytes = [...Buffer.from(char)];
  const first = bytes.findIndex((byte) => BLANK_BYTES.has(byte));

  return bytes.slice(first).every((byte) => BLANK_BYTES.has(byte));
};

// The rules take a backslash for the escape character, and one at the end would
// take the blank behind the text along.
const withoutOpenBackslash = (text: string): string => {
  let end = text.length;

  while (text[end - 1] === "\\") {
    end -= 1;
  }

  return (text.length - end) % 2 === 0 ? text : text.slice(0, -1);
};

const charAt = (text: string, at: number): string =>
  at < text.length ? String.fromCodePoint(text.codePointAt(at) ?? 0) : "";

// The first byte of a letter that ends a flag stays in the flag.
const readFlag = (
  text: string,
  start: number,
  escapeCharacter: string
): Flag => {
  let end = start;
  let flag = "";
  let last = charAt(text, end);
  let quote = "";

  while (last !== "" && (quote !== "" || !endsFlag(last))) {
    const opensQuote = quote === "" && (last === "'" || last === '"');

    if (opensQuote || last === quote) {
      quote = opensQuote ? last : "";
    } else if (last !== escapeCharacter) {
      flag += last;
    } else if (isAscii(text.charAt(end + 1))) {
      end += 1;
      flag += text.charAt(end);
    }

    end += last.length;
    last = charAt(text, end);
  }

  return { end, flag: BLANKS.has(last) ? flag : flag + last, last };
};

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
  let written = "";

  const skipBlanks = (): void => {
    while (BLANKS.has(text[at])) {
      at += 1;
    }
  };

  skipBlanks();

  while (text.startsWith("--", at)) {
    const start = at;
    const { end, flag, last } = readFlag(text, at, escapeCharacter);

    at = end;

    if (flag === "--") {
      break;
    }

    flags.push(flag);
    at += isAscii(last) || endsInBlanks(last) ? last.length : 0;
    skipBlanks();
    written += isAscii(last)
      ? text.slice(start, at)
      : `${withoutOpenBackslash(text.slice(start, at))} `;
  }

  return { command: trimGoSpace(text.slice(at)), flags, written };
};

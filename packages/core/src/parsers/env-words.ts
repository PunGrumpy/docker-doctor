import { GO_SPACE_RE } from "./go-space";

interface EnvWord {
  end: number;
  start: number;
}

/**
 * Where each word of an ENV or ARG starts and ends for BuildKit (`parseWords`
 * in its parser/line_parsers.go). A blank inside quotes or behind the escape
 * character belongs to the word, and a quote that nothing closes runs to the
 * end of the instruction.
 */
export const splitEnvWords = (
  text: string,
  escapeCharacter: string
): EnvWord[] => {
  const words: EnvWord[] = [];
  let start = -1;
  let quote = "";
  let at = 0;

  while (at < text.length) {
    const character = text[at];

    if (quote === "" && GO_SPACE_RE.test(character)) {
      if (start !== -1) {
        words.push({ end: at, start });
        start = -1;
      }
    } else {
      start = start === -1 ? at : start;

      if (character === escapeCharacter && quote !== "'") {
        at += 1;
      } else if (character === quote) {
        quote = "";
      } else if (quote === "" && (character === '"' || character === "'")) {
        quote = character;
      }
    }

    at += 1;
  }

  if (start !== -1) {
    words.push({ end: text.length, start });
  }

  return words;
};

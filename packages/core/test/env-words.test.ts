import { expect, test } from "bun:test";

import { splitEnvWords } from "../src/parsers/env-words";

const wordsOf = (text: string, escapeCharacter: string): string[] =>
  splitEnvWords(text, escapeCharacter).map(({ end, start }) =>
    text.slice(start, end)
  );

// The words are those that BuildKit v0.35.2 reads in an ENV with this text.
test.each([
  ["A=b C=d", "\\", ["A=b", "C=d"]],
  ["  A=b \t\v\fC=d  ", "\\", ["A=b", "C=d"]],
  ["A=b\u0085C=d\u00A0E=f\u2028G=h", "\\", ["A=b", "C=d", "E=f", "G=h"]],
  ["A=b\rC=d", "\\", ["A=b", "C=d"]],
  ["A=b\uFEFFC=d", "\\", ["A=b\uFEFFC=d"]],
  ['A="b c" D=e', "\\", ['A="b c"', "D=e"]],
  ["A='b c'd\" e\"f G=h", "\\", ["A='b c'd\" e\"f", "G=h"]],
  ["A=\"it's\" B='say \"' C=d", "\\", ['A="it\'s"', "B='say \"'", "C=d"]],
  ['A="b\\" c" D=e', "\\", ['A="b\\" c"', "D=e"]],
  ["A='b\\' C=d", "\\", ["A='b\\'", "C=d"]],
  ["A=b\\ c D=e", "\\", ["A=b\\ c", "D=e"]],
  ["A=b\\\\ C=d", "\\", ["A=b\\\\", "C=d"]],
  ['A=b\\" C=d', "\\", ['A=b\\"', "C=d"]],
  ["A=b\\ C=d", "`", ["A=b\\", "C=d"]],
  ['A="b`" c" D=e', "`", ['A="b`" c"', "D=e"]],
  ['A="b\\" C=d', "`", ['A="b\\"', "C=d"]],
  ['A="b C=d', "\\", ['A="b C=d']],
  ["A=b C='d e", "\\", ["A=b", "C='d e"]],
  ["A=\u{1F600} B=\u00E9", "\\", ["A=\u{1F600}", "B=\u00E9"]],
  ["", "\\", []],
  [" \t", "\\", []],
])("the words of %j with the escape character %s", (text, character, words) => {
  expect(wordsOf(text, character)).toEqual(words);
});

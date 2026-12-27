import { describe, expect, test } from "bun:test";

import { redactComposeLines } from "../src/rules/redact-compose";
import { redactSecretLines, redactSecrets } from "../src/rules/redact-secrets";
import { redactSubject } from "../src/runners/redact-subject";
import { createRandom } from "./random";

// A letter of one UTF-16 unit and a letter of two. The mask reads both alike, so
// its output differs only where a place has moved.
const SHORT = "é";
const LONG = "𠮷";

// In double quotes, YAML also takes four characters for the one and ten for the
// other.
const SHORT_ESCAPE = String.raw`\xe9`;
const LONG_ESCAPE = String.raw`\U00020bb7`;

const PIECES = [
  "API_TOKEN=",
  "--password ",
  "curl -u me:",
  "https://me:",
  "@git.test",
  '"$(login --token="abc def" x)"',
  "'$(login --token='abc def')'",
  "`login --token='abc def'`",
  "sh -c 'login --token \"abc def\"'",
  '"',
  "'",
  "`",
  "\\",
  "$(",
  ")",
  "[",
  "]",
  "{",
  "}",
  ";",
  ",",
  "=",
  "&&",
  " ",
  " ",
  " ",
  "abc",
  SHORT,
  SHORT,
  `\`${SHORT}`,
  `\\${SHORT}`,
];

const HEADS = [
  "RUN ",
  "ONBUILD RUN ",
  "CMD ",
  "HEALTHCHECK CMD ",
  "ENV API_TOKEN=",
  "ENV API_TOKEN ",
  "ENV A=",
  "ARG A=",
  "LABEL a=",
  "# ",
  "",
];

const MAX_PIECES = 16;
const TEXTS = 1500;
const TIMEOUT_MS = 60_000;

const createTexts = (seed: number): string[] => {
  const random = createRandom(seed);

  const pick = (items: readonly string[]): string =>
    items[Math.floor(random() * items.length)] ?? "";

  return Array.from({ length: TEXTS }, () => {
    const count = 1 + Math.floor(random() * MAX_PIECES);
    const text = Array.from({ length: count }, () => pick(PIECES)).join("");

    return pick(HEADS) + text;
  });
};

const lengthen = (text: string): string => text.replaceAll(SHORT, LONG);

type Mask = (text: string) => string;

const quoted = (text: string): string => `  a: ${JSON.stringify(text)}`;

const escaped = (text: string): string =>
  quoted(text).replaceAll(SHORT, SHORT_ESCAPE).replaceAll(LONG, LONG_ESCAPE);

const inCompose =
  (write: (text: string) => string): Mask =>
  (text) =>
    redactComposeLines(["x-a:", write(text)]).join("\n");

const MASKS: [string, Mask][] = [
  ["a Dockerfile", (text) => redactSecretLines([text]).join("\n")],
  [
    "a Dockerfile with a backtick directive",
    (text) => redactSecretLines(["# escape=`", text]).join("\n"),
  ],
  [
    "a heredoc",
    (text) => redactSecretLines(["RUN <<EOF", text, "EOF"]).join("\n"),
  ],
  ["a message", redactSecrets],
  ["the subject of a fingerprint", redactSubject],
  ["a block of a Compose file", inCompose((text) => `  a: |\n    ${text}`)],
  ["a quoted value of a Compose file", inCompose(quoted)],
  [
    "a Compose value with escapes",
    (text) =>
      inCompose(escaped)(text)
        .replaceAll(SHORT_ESCAPE, SHORT)
        .replaceAll(LONG_ESCAPE, LONG),
  ],
];

describe("the place of a secret behind a letter of two UTF-16 units", () => {
  test("is right where a backtick escapes the letter", () => {
    expect(
      redactSecretLines([
        "# escape=`",
        `RUN echo "\`${LONG}\`${LONG}" "$(login --token="abc def")"`,
      ]).at(1)
    ).toBe(`RUN echo "\`${LONG}\`${LONG}" "$(login --token=***)"`);
  });

  test.each(MASKS)(
    "is right in %s",
    (_name, mask) => {
      const moved = createTexts(7).filter(
        (text) => mask(lengthen(text)) !== lengthen(mask(text))
      );

      expect(moved).toEqual([]);
    },
    TIMEOUT_MS
  );
});

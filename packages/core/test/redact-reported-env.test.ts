import { expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactSecretLines } from "../src/rules/redact-secrets";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const SEEDS = [5, 1877, 40_961, 812_347, 9_300_101, 77_777_777];
const ROUNDS = 500;
const PIECE_LENGTH = 5;
const LETTERS = "bcdfghjkmnpqrtvwxz2345679BCDFGHJKMNPQRTVWXZ";

let state = 1;

const below = (limit: number): number => {
  state = (state * 48_271) % 2_147_483_647;

  return state % limit;
};

const pick = <Item>(items: readonly Item[]): Item => items[below(items.length)];

interface Pair {
  key: string;
  value: string;
}

// Each pair of a file has a key and a value of its own, so a finding names the
// value that the frame has to hide.
const createPair = (index: number): Pair => ({
  key: `API_TOKEN_${"ABCDEFGH"[index]}`,
  value: Array.from({ length: 14 }, () => LETTERS[below(LETTERS.length)]).join(
    ""
  ),
});

type Spell = (pair: Pair) => string;

const PAIRS: readonly Spell[] = [
  ({ key, value }) => `${key}=${value}`,
  ({ key, value }) => `${key}="${value}"`,
  ({ key, value }) => `${key}='ab ${value}'`,
  ({ key, value }) => `${key}=ab;${value}`,
  ({ key, value }) => `${key}=ab&${value}|c`,
  ({ key, value }) => `${key}=ab" ${value}"c`,
  ({ key, value }) => `${key}="ab\\" ${value}"`,
  ({ key, value }) => `${key}=ab\\ ${value}`,
  ({ key, value }) => `DSN="host=db ${key}=${value}"`,
  ({ key, value }) => `DSN='host=db ${key}=ab;${value}'`,
  ({ key, value }) => `DSN="host=db ${key}=\\"ab ${value}\\""`,
  ({ key, value }) => `DSN="host=db ${key}=ab\\ ${value}"`,
  ({ key, value }) => `DSN='host=db ${key}="ab\\" ${value}"'`,
  ({ key, value }) => `DSN='host=db ${key}=ab"c ${value}" d'`,
  ({ key, value }) => `DSN='host=db ${key}=ab" ${value}"'`,
  ({ key, value }) => `DSN="host=db ${key}='ab'' ${value}' d"`,
  ({ key, value }) => `GET="-H 'Cookie: a=b' ${key}=${value}"`,
  ({ key, value }) => `GET='-H "Cookie: a=b; ${key}=${value}"'`,
  ({ key, value }) => `GET="curl -u me:ab ${key}=${value}"`,
  ({ key, value }) => `URL=https://h.example/x?a=b ${key}=${value}`,
  ({ key, value }) => `URL="https://me:ab@h.example/x?a=b" ${key}=${value}`,
  () => "MODE=prod",
  () => 'DSN="host=db password="',
  () => 'TITLE="a b"',
];

const LEGACY_FORMS: readonly Spell[] = [
  ({ key, value }) => `${key} ${value}`,
  ({ key, value }) => `${key} ab;${value} c`,
  ({ key, value }) => `${key} "Authorization: Bearer ${value}"`,
  ({ key, value }) => `DSN host=db ${key}=${value}`,
  ({ key, value }) => `DSN host=db ${key}=ab\\ ${value}`,
  ({ key, value }) => `DSN "host=db ${key}=\\"ab ${value}\\""`,
  ({ key, value }) => `DSN host=db ${key}=ab" ${value}"`,
  ({ key, value }) => `GET curl --token ab ${key}=ab&${value}`,
];

const KEYWORDS = ["ENV", "ENV --", "ARG", "ONBUILD ENV", "ONBUILD -- ENV --"];

// What a line can leave open for the lines below it.
const OPEN_TEXTS = [
  "a",
  "it's",
  'say "a',
  'ENV A="Cookie: a',
  "ENV A='b",
  "ENV A=https://h.example/?a",
  "ENV A b",
  "curl -u me:a",
  "curl --password",
  "curl -H 'Authorization: Bearer a",
];

const LINE_ENDS = ["\n", " \t\n", "\n  # note\n", "\n\n", "\r\n"];
const INDENTS = ["", "  ", "\t"];
const PLAIN_BLANK_RE = /[^\\] $/u;

const createInstruction = (pairs: readonly Pair[]): string => {
  const keyword = pick(KEYWORDS);

  const spelled =
    below(4) === 0 && !keyword.startsWith("ARG")
      ? pick(LEGACY_FORMS)(pairs[0])
      : pairs.map((pair) => pick(PAIRS)(pair)).join(" ");

  const line = `${keyword} ${spelled}`;

  const cuts = Array.from(
    { length: below(4) },
    () => 1 + below(line.length - 1)
  );

  let instruction = line;

  // From the last cut to the first, so that each stays in its place.
  for (const cut of new Set(cuts.toSorted((a, b) => b - a))) {
    // A backslash would escape the one that continues the line. The blanks in
    // front of the next line belong to the text, so they need one before them.
    if (line[cut - 1] !== "\\") {
      const indent = PLAIN_BLANK_RE.test(line.slice(0, cut))
        ? pick(INDENTS)
        : "";

      instruction = `${instruction.slice(0, cut)}\\${pick(LINE_ENDS)}${indent}${instruction.slice(cut)}`;
    }
  }

  return instruction;
};

const createLinesAbove = (): string => {
  const open = `${pick(OPEN_TEXTS)} \\\n`;

  return pick([
    "",
    "USER node\n",
    `RUN cat <<'#'\n${open}#\n`,
    `RUN cat <<'#'\n${open}${pick(OPEN_TEXTS)} \\\n#\n`,
    `RUN cat <<EOF\n${open}EOF\n`,
    `{{ ${pick(OPEN_TEXTS)} }} \\\n`,
  ]);
};

const showsPieceOf = (value: string, frame: string): boolean =>
  Array.from({ length: value.length - PIECE_LENGTH + 1 }, (_, at) =>
    value.slice(at, at + PIECE_LENGTH)
  ).some((piece) => frame.includes(piece));

// A reader puts the halves of a word back together.
const BREAK_RE = /\\[ \t]*\r?\n(?:[ \t]*(?:#.*)?\r?\n)*[ \t]*/gu;

test.each(SEEDS)("the frame hides each reported value, seed %d", (seed) => {
  state = seed;

  const shown: string[] = [];
  let reported = 0;

  for (let round = 0; round < ROUNDS; round += 1) {
    const pairs = Array.from({ length: 1 + below(3) }, (_, index) =>
      createPair(index)
    );

    const content = `FROM alpine:3.21\n${createLinesAbove()}${createInstruction(pairs)}\nUSER node`;

    const messages = runDockerfileRules(
      parseDockerfile(content),
      "Dockerfile",
      []
    ).flatMap(({ message, rule }) =>
      rule === "docker-doctor/no-secrets-in-env" ? [message] : []
    );

    const frame = redactSecretLines(content.split(/\r?\n/u))
      .join("\n")
      .replaceAll(BREAK_RE, "");

    for (const { key, value } of pairs) {
      if (messages.some((message) => message.includes(`'${key}'`))) {
        reported += 1;

        if (showsPieceOf(value, frame)) {
          shown.push(content);
        }
      }
    }
  }

  expect(shown).toEqual([]);
  expect(reported).toBeGreaterThan(ROUNDS);
});

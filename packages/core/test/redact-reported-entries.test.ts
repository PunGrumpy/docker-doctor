import { expect, test } from "bun:test";

import { parseCompose } from "../src/parsers/compose-parser";
import { redactComposeLines } from "../src/rules/redact-compose";
import { runComposeRules } from "../src/runners/compose-runner";
import { createRandom } from "./random";

const SEEDS = [3, 1201, 58_003, 640_007, 7_100_009, 81_818_181];
const ROUNDS = 200;
const TIMEOUT_MS = 60_000;
const WORD = "k7Zq";

// What ends or quotes a value in a shell, in a list of options or in a
// connection string. In a list of a Compose file each of them is text.
const PIECES = [
  " ",
  ",",
  ";",
  "&",
  "|",
  "'",
  '"',
  '""',
  "\\",
  "$X",
  `\${X:-ab}`,
  "$$",
  "#",
  "(",
  ")",
  "=",
  "user=",
  "a",
];

type Spell = (text: string) => string;

const SPELLINGS: readonly Spell[] = [
  (text) => JSON.stringify(text),
  (text) => `'${text.replaceAll("'", "''")}'`,
];

const entryOf = (value: string, spell: Spell): string => {
  const entry = `API_TOKEN=${value}`;

  return `- ${spell(entry)}`;
};

const PLACES: readonly ((value: string, spell: Spell) => string)[] = [
  (value, spell) => `environment:\n      ${entryOf(value, spell)}`,
  (value, spell) => `environment:\n      API_TOKEN: ${spell(value)}`,
  (value, spell) =>
    `build:\n      context: .\n      args:\n        ${entryOf(value, spell)}`,
];

const SECRETS_RULE = "docker-doctor/no-plaintext-secrets";

// The mask keeps the quotes of a list entry and hides those of a mapping value.
// The blanks at the ends of a value may stay.
const withoutQuotesAndBlanks = (text: string): string =>
  text.replaceAll(/["' ]/gu, "");

test.each(SEEDS)(
  "a value that no-plaintext-secrets reports is hidden whole, seed %d",
  (seed) => {
    const random = createRandom(seed);

    const pick = <Item>(items: readonly Item[]): Item =>
      items[Math.floor(random() * items.length)];

    const createPieces = (): string =>
      Array.from({ length: Math.floor(random() * 4) }, () => pick(PIECES)).join(
        ""
      );

    const shown: string[] = [];
    let reported = 0;

    for (let round = 0; round < ROUNDS; round += 1) {
      const value = `${createPieces()}${WORD}${createPieces()}`;
      const spell = pick(SPELLINGS);
      const place = pick(PLACES);

      const write = (text: string): string =>
        `services:\n  web:\n    ${place(text, spell)}`;

      const content = write(value);
      const document = parseCompose(content, "compose.yaml");

      const isReported = runComposeRules(document, "compose.yaml").some(
        ({ rule }) => rule === SECRETS_RULE
      );

      if (isReported) {
        const frame = redactComposeLines(content.split("\n")).join("\n");

        reported += 1;

        if (
          withoutQuotesAndBlanks(frame) !== withoutQuotesAndBlanks(write("***"))
        ) {
          shown.push(`${content}\n${frame}`);
        }
      }
    }

    expect(shown).toEqual([]);
    expect(reported).toBeGreaterThan(ROUNDS / 2);
  },
  TIMEOUT_MS
);

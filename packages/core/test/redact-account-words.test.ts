import { describe, expect, test } from "bun:test";

import { redactSecretLines } from "../src/rules/redact-secrets";
import { createRandom } from "./random";

const FAKE_VALUE = "Fk3v4lu3Zq9";

const TIMEOUT_MS = 60_000;

const mask = (line: string): string => redactSecretLines([line]).join("\n");

const inCommand = (word: string): string =>
  `RUN echo -e ${word} | chpasswd && true`;

// With an odd quote in front of the word.
const inComment = (word: string): string =>
  `# don't echo -e ${word} | chpasswd, it's old`;

describe("the word in front of a pipe to chpasswd", () => {
  test.each([
    [String.raw`'a:<value>\nlast:'"$LAST"`, String.raw`'a:***\nlast:'"$LAST"`],
    [String.raw`'a:<value>\nlast:'$LAST`, String.raw`'a:***\nlast:'$LAST`],
    [String.raw`'a:two <value>\nlast:it'\''s'`, String.raw`'a:***\nlast:***'`],
    [String.raw`"a:<value>\nlast:it\"s"`, String.raw`"a:***\nlast:***"`],
    [`root:"two <value>"ab`, "root:***"],
    [`root:'two '"<value>"ab`, "root:***"],
    [`"root:<value>"ab`, '"root:***'],
    [String.raw`root:two\ <value>`, "root:***"],
    [String.raw`root:ab\$<value>`, "root:***"],
    [`"$NAME":<value>`, '"$NAME":***'],
    [`"$NAME:"<value>`, '"$NAME:***'],
  ])("%s is hidden to the end of each password", (word, masked) => {
    const written = word.replace("<value>", FAKE_VALUE);

    expect(mask(inCommand(written))).toBe(inCommand(masked));
    expect(mask(inComment(written))).not.toContain(FAKE_VALUE);
  });

  // In single quotes a backslash is a character like any other. Behind an odd quote
  // the last quote of such a word looks like an escaped one.
  test.each([
    [String.raw`root:'two <value>\'`, "root:***"],
    [String.raw`root:'a b''<value>\'`, "root:***"],
    [String.raw`"root:"'ab <value>\'`, `"root:***'`],
    [String.raw`'root:ab;<value>\'"cd"`, `'root:***"`],
  ])("%s is hidden with its backslash", (word, masked) => {
    const written = word.replace("<value>", FAKE_VALUE);

    expect(mask(inCommand(written))).toBe(inCommand(masked));
  });

  test.each([
    `'root:'"$PW"`,
    `"root:""$PW"`,
    `"root:"\${PW}`,
    `root:"$(cat /run/secrets/root)"`,
    String.raw`root:\$PW`,
    String.raw`root:\"\$PW\"`,
    String.raw`root:'\''"$PW"'\''`,
  ])("%s holds no password", (word) => {
    const written = [inCommand(word), inComment(word)];

    expect(written.map(mask)).toEqual(written);
  });
});

// Without `n` and `t`, which read as a line break and a tab behind a backslash.
const LETTERS = "abcdefghijkmpqrsuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789".split(
  ""
);

const SIGNS = " ;&|,=(){}<>*?#@!%^~+:/.'\"$`\\".split("");

const LINE_BREAK = String.raw`\n`;
const ESCAPED_QUOTE = String.raw`'\''`;
const DOUBLE_QUOTED_QUOTE = `'"'"'`;

type Write = (text: string) => string;

const inSingleQuotes = (text: string, quote: string): string =>
  `'${text.replaceAll("'", quote)}'`;

// The ways to write a part of a word. The last one needs no quotes.
const SPELLINGS: readonly Write[] = [
  (text) =>
    `"${text
      .split(LINE_BREAK)
      .map((line) => line.replaceAll(/["\\$`]/gu, "\\$&"))
      .join(LINE_BREAK)}"`,
  (text) => inSingleQuotes(text, ESCAPED_QUOTE),
  (text) => inSingleQuotes(text, DOUBLE_QUOTED_QUOTE),
  (text) =>
    text
      .split(LINE_BREAK)
      .map((line) => line.replaceAll(/\W/gu, "\\$&"))
      .join(`'${LINE_BREAK}'`),
];

const AROUND: readonly Write[] = [
  (command) => `sh -c "${command.replaceAll(/["\\$`]/gu, "\\$&")}"`,
  (command) => `sh -c ${inSingleQuotes(command, ESCAPED_QUOTE)}`,
  (command) => `sh -c ${inSingleQuotes(command, DOUBLE_QUOTED_QUOTE)}`,
  (command) => `OUT="$(${command})"`,
  (command) => `echo "a b" && ${command}`,
];

describe("a random list of accounts", () => {
  test.each([1, 2, 3, 4])(
    "looks the same for any passwords of one form, seed %i",
    (seed) => {
      const random = createRandom(seed);

      const pick = <Item>(items: readonly Item[]): Item =>
        items[Math.floor(random() * items.length)];

      const some = <Item>(limit: number, make: () => Item): Item[] =>
        Array.from({ length: Math.floor(random() * limit) }, make);

      for (let round = 0; round < 400; round += 1) {
        // An empty text stands for a letter.
        const accounts = [null, ...some(3, () => null)].map(() => ({
          form: [
            "",
            ...Array.from({ length: 9 }, () =>
              random() < 0.25 ? pick(SIGNS) : ""
            ),
          ],
          user: pick(["root", "me", "app-user", "www_data"]),
        }));

        const last = pick(["", "$LAST", '"$LAST"', `\${LAST}`, `"\${LAST}"`]);
        const cuts = [0, random(), random(), 1].toSorted((a, b) => a - b);
        const spellings = [pick(SPELLINGS), pick(SPELLINGS), pick(SPELLINGS)];
        const around = some(3, () => pick(AROUND));

        const withNewPasswords = (): string => {
          const lines = accounts.map(({ form, user }) =>
            [user, form.map((sign) => sign || pick(LETTERS)).join("")].join(":")
          );

          const list = [...lines, ...(last === "" ? [] : ["last:"])].join(
            LINE_BREAK
          );

          // A cut inside of a `\n` moves behind it.
          const places = cuts.map((cut) => {
            const place = Math.floor(cut * list.length);

            return list.startsWith(LINE_BREAK, place - 1) ? place + 1 : place;
          });

          const parts = spellings.map((spell, index) => {
            const part = list.slice(places[index], places[index + 1]);

            return part === "" ? "" : spell(part);
          });

          let command = `echo -e ${parts.join("")}${last} | chpasswd`;

          for (const wrap of around) {
            command = wrap(command);
          }

          return command;
        };

        const line = `RUN ${withNewPasswords()}`;
        const other = `RUN ${withNewPasswords()}`;

        expect({ line, masked: mask(line) }).toEqual({
          line,
          masked: mask(other),
        });
      }
    },
    TIMEOUT_MS
  );
});

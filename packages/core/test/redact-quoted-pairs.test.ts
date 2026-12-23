import { expect, test } from "bun:test";

import { redactSecretLines, redactSecrets } from "../src/rules/redact-secrets";

const FAKE_VALUE = "Fk3v4lu3Zq9Xw7";

// The first quoted word of each line ends in a pair. If the value of the pair
// took the closing quote along, whatever is found by that quote would be missed.
const LINES = [
  {
    frame: ['"https://h.example/x?***"', "-H", "'X-Api-Key: ***'", "&&", "ls"],
    name: "a URL",
    words: [
      '"https://h.example/x?sig=abc&token=def"',
      "-H",
      `'X-Api-Key: ${FAKE_VALUE}'`,
      "&&",
      "ls",
    ],
  },
  {
    frame: ["-H", '"Cookie: ***"', "$URL", "&&", "mysql", "-p***", "db"],
    name: "a cookie header",
    words: [
      "-H",
      '"Cookie: a=b1c2d3; token=e4f5g6"',
      "$URL",
      "&&",
      "mysql",
      `-p"${FAKE_VALUE}"`,
      "db",
    ],
  },
  {
    frame: ["-H", '"Authorization: ***"', "$URL"],
    name: "an authorization header",
    words: [
      "-H",
      `"Authorization: OAuth consumer_key=${FAKE_VALUE}, oauth_token=abc123x"`,
      "$URL",
    ],
  },
  {
    frame: ["-H", '"Cookie: ***"', "-o", "/out", "$URL", "&&", "make"],
    name: "a header in front of other words",
    words: [
      "-H",
      '"Cookie: session=abc; csrf_token=def123"',
      "-o",
      "/out",
      "$URL",
      "&&",
      "make",
    ],
  },
];

// The command on one line, and once for each word with a line break before it.
const spellings = (words: readonly string[]): string[][] => [
  [`RUN curl ${words.join(" ")}`],
  ...words.map((_, index) => [
    `RUN curl ${words.slice(0, index).join(" ")} \\`,
    `  ${words.slice(index).join(" ")}`,
  ]),
];

test.each(LINES)("a pair at the end of $name", (line) => {
  expect(spellings(line.words).map(redactSecretLines)).toEqual(
    spellings(line.frame)
  );
});

const PIECES = [
  "RUN",
  "curl",
  "&&",
  "|",
  "#",
  "$URL",
  '"',
  "'",
  `-H "Cookie: a=b; token=${FAKE_VALUE}"`,
  `-H 'X-Api-Key: ${FAKE_VALUE}'`,
  `-H "Authorization: Bearer ${FAKE_VALUE}"`,
  `"https://h.example/x?sig=a&token=${FAKE_VALUE}"`,
  `https://me:${FAKE_VALUE}@h.example/x`,
  `-u me:${FAKE_VALUE}`,
  `-u "me:token=${FAKE_VALUE}"`,
  `mysql -p"${FAKE_VALUE}"`,
  `--password ${FAKE_VALUE}`,
  `--token="${FAKE_VALUE}"`,
  `DB_PASSWORD=${FAKE_VALUE}`,
  `DB_PASSWORD ${FAKE_VALUE}`,
  `DSN="host=db password=${FAKE_VALUE}"`,
  `echo "me:${FAKE_VALUE}" | chpasswd`,
  `npm config set _authToken ${FAKE_VALUE}`,
] as const;

const randomLines = (seed: number, count: number): string[] => {
  let state = seed;

  return Array.from({ length: count }, () =>
    Array.from({ length: 6 }, () => {
      state = (state * 48_271) % 2_147_483_647;

      return PIECES[state % PIECES.length];
    }).join(" ")
  );
};

test("the code frame masks a line as a message masks it", () => {
  const lines = randomLines(11, 5000);

  expect(lines.flatMap((line) => redactSecretLines([line]))).toEqual(
    lines.map(redactSecrets)
  );
});

const countValues = (text: string): number => text.split(FAKE_VALUE).length - 1;

// An ENV may hide more in the frame. A quote that nothing closes takes the rest
// of the line into the value.
test("the code frame of an ENV shows no value that a message hides", () => {
  const lines = randomLines(12, 5000).map((line) => `ENV ${line}`);

  expect(
    lines.filter(
      (line) =>
        countValues(redactSecretLines([line]).join("\n")) >
        countValues(redactSecrets(line))
    )
  ).toEqual([]);
});

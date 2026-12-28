import { expect, test } from "bun:test";

import {
  findInstructionSecrets,
  maskSpans,
  redactSecretLines,
  redactSecrets,
} from "../src/rules/redact-secrets";
import { createRandom } from "./random";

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

// Thousands of lines take seconds on a machine that runs other jobs as well.
const TIMEOUT_MS = 60_000;

test(
  "the code frame masks a line as a message masks it",
  () => {
    const lines = randomLines(11, 5000);

    expect(lines.flatMap((line) => redactSecretLines([line]))).toEqual(
      lines.map((line) =>
        line.startsWith("RUN ")
          ? maskSpans(line, findInstructionSecrets(line, "\\"))
          : redactSecrets(line)
      )
    );
  },
  TIMEOUT_MS
);

const countValues = (text: string): number => text.split(FAKE_VALUE).length - 1;

// An ENV may hide more in the frame. A quote that nothing closes takes the rest
// of the line into the value.
test(
  "the code frame of an ENV shows no value that a message hides",
  () => {
    const lines = randomLines(12, 5000).map((line) => `ENV ${line}`);

    expect(
      lines.filter(
        (line) =>
          countValues(redactSecretLines([line]).join("\n")) >
          countValues(redactSecrets(line))
      )
    ).toEqual([]);
  },
  TIMEOUT_MS
);

const QUOTED_TEXTS: readonly ((
  password: string,
  quote: string,
  other: string
) => string)[] = [
  (password, quote) => `RUN psql ${quote}host=db password=${password}${quote}`,
  (password, quote) => `RUN psql ${quote}password=${password} user=me${quote}`,
  (password, quote) => `RUN login ${quote}--password=${password}${quote} go`,
  (password, quote) => `RUN sh -c ${quote}login --password ${password}${quote}`,
  (password, quote) => `RUN export A=1 ${quote}API_TOKEN=${password}${quote}`,
  (password, quote) =>
    `RUN docker run -e ${quote}API_TOKEN=${password}${quote}`,
  (password, quote) =>
    `RUN S="$(psql ${quote}password=${password} a=b${quote})"`,
  (password, quote) => `RUN echo [${quote}password=${password}${quote}, 1]`,
  (password, quote, other) =>
    `RUN psql ${quote}host=${other}db${other} password=${password} a=b${quote}`,
  (password, quote, other) =>
    `RUN ["psql", ${quote}host=${other}db${other} password=${password}${quote}, 1]`,
  (password, quote, other) =>
    `RUN echo [${other}a${other}, 1] && psql ${quote}password=${password}${quote}`,
  (password, quote, other) =>
    `RUN psql ${quote}sep=${other},${other} password=${password}${quote}`,
  (password, quote, other) =>
    `RUN psql ${quote}host=${other}:${other};password=${password} a=b${quote}`,
  (password, quote, other) =>
    `RUN psql ${quote}list=[${other},${other}] password=${password}${quote}`,
];

// All of these can be a part of a password in quotes. A `:` is left out, because
// `ab://cd` is a URL without a password.
const SIGNS = `,,,]][{}()<>#=@/?!%^~+.-_*a7`.split("");
const SEEDS = [3, 68, 1207];
const ROUNDS = 4000;

test.each(SEEDS)(
  "the frame of a quoted text does not depend on the password, seed %d",
  (seed) => {
    const random = createRandom(seed);

    const pick = <Item>(items: readonly Item[]): Item =>
      items[Math.floor(random() * items.length)];

    const different: string[] = [];

    for (let round = 0; round < ROUNDS; round += 1) {
      const text = QUOTED_TEXTS[round % QUOTED_TEXTS.length];
      const [quote, other] = random() < 0.5 ? [`"`, `'`] : [`'`, `"`];
      const signs = [...SIGNS, other, other, other];

      const createSigns = (): string =>
        Array.from({ length: Math.floor(random() * 4) }, () =>
          pick(signs)
        ).join("");

      const password = `k7Zq${createSigns()}x9Wm${createSigns()}p4Rt`;
      const line = text(password, quote, other);

      if (
        redactSecretLines([line])[0] !==
        redactSecretLines([text("k7Zq", quote, other)])[0]
      ) {
        different.push(line);
      }
    }

    expect(different).toEqual([]);
  },
  TIMEOUT_MS
);

import { describe, expect, test } from "bun:test";

import { redactSecretLines } from "../src/rules/redact-secrets";

// BuildKit takes a continuation out of the line, so a break may sit inside a
// key, a flag, a URL scheme, a token prefix or the value itself, and the
// halves are one word to the build.
const FAKE_VALUE = "Fk3v4lu3Zq9Xw7";
const FAKE_TOKEN = `ghp_${"a1B2c3D4e5".repeat(3)}`;

const SECRET_LINES: readonly (readonly [line: string, secret: string])[] = [
  [`ENV DB_PASSWORD=${FAKE_VALUE}`, FAKE_VALUE],
  [`ENV DB_PASSWORD ${FAKE_VALUE}`, FAKE_VALUE],
  [`ONBUILD ENV DB_PASSWORD ${FAKE_VALUE}`, FAKE_VALUE],
  [`ARG DB_PASSWORD=${FAKE_VALUE}`, FAKE_VALUE],
  [`ENV DB_PASSWORD="${FAKE_VALUE} ${FAKE_VALUE}"`, FAKE_VALUE],
  [`ENV NAME=${FAKE_TOKEN}`, FAKE_TOKEN],
  [`RUN curl -H "Authorization: Bearer ${FAKE_TOKEN}" x.test`, FAKE_TOKEN],
  [`RUN curl -u me:${FAKE_VALUE} x.test`, FAKE_VALUE],
  [`RUN curl https://x.test/a?sig=${FAKE_VALUE}`, FAKE_VALUE],
  [`RUN curl ''https://x.test/a?sig=${FAKE_VALUE}''${FAKE_VALUE}`, FAKE_VALUE],
  [`RUN git clone https://me:${FAKE_VALUE}@x.test/a`, FAKE_VALUE],
  [`RUN login --password ${FAKE_VALUE} --yes`, FAKE_VALUE],
  [`RUN login -token "${FAKE_VALUE} ${FAKE_VALUE}"`, FAKE_VALUE],
  [`RUN sh -c 'login --password ${FAKE_VALUE}'`, FAKE_VALUE],
  [`RUN export API_KEY=${FAKE_VALUE} && true`, FAKE_VALUE],
  [`RUN npm config set _authToken ${FAKE_VALUE}`, FAKE_VALUE],
  [`RUN mysql -p${FAKE_VALUE} app`, FAKE_VALUE],
  [`RUN echo 'root:${FAKE_VALUE}' | chpasswd`, FAKE_VALUE],
];

const OPEN_LINES = [
  "ENV PATH=/usr/local/bin:$PATH NODE_ENV=production",
  "ENV API_TOKEN $API_TOKEN",
  "RUN apt-get update && apt-get install -y curl",
  "RUN login --password $PASSWORD --yes",
  "RUN git clone https://github.com/docker/cli /src",
  "COPY --from=build /app/server /usr/local/bin/server",
] as const;

// What may stand between the two halves of a word: an escape character with
// or without blanks after it, and the comment and blank lines BuildKit drops.
const LINE_ENDS = ["\n", " \t\n", "\r\r\n", "\n  # note\n", "\n\n"] as const;

const ESCAPES = [
  { escapeCharacter: "\\", head: [] },
  { escapeCharacter: "`", head: ["# escape=`"] },
] as const;

const brokenAt = (line: string, indexes: readonly number[]): string[][] =>
  ESCAPES.flatMap(({ escapeCharacter, head }) =>
    LINE_ENDS.flatMap((lineEnd) =>
      indexes.map((index) => {
        const lineBreak = `${escapeCharacter}${lineEnd}`;
        const broken = `${line.slice(0, index)}${lineBreak}${line.slice(index)}`;

        return [...head, ...broken.split("\n")];
      })
    )
  );

const brokenAnywhere = (line: string): string[][] =>
  brokenAt(
    line,
    Array.from({ length: line.length - 1 }, (_, index) => index + 1)
  );

const brokenAtBlanks = (line: string): string[][] =>
  brokenAt(
    line,
    [...line.matchAll(/ /gu)].flatMap(({ index }) => [index, index + 1])
  );

const PIECE_LENGTH = 5;
const COMMENT_OR_BLANK_RE = /^\s*(?:#.*)?$/u;
const ESCAPE_AT_END_RE = /[\\`]$/u;

// A reader puts the halves of a word back together, so the text is searched
// with its breaks taken out.
const showsPieceOf = (secret: string, lines: string[]): boolean => {
  const read = lines
    .flatMap((line) =>
      COMMENT_OR_BLANK_RE.test(line)
        ? []
        : [line.trimEnd().replace(ESCAPE_AT_END_RE, "")]
    )
    .join("");

  return Array.from({ length: secret.length - PIECE_LENGTH + 1 }, (_, at) =>
    secret.slice(at, at + PIECE_LENGTH)
  ).some((piece) => read.includes(piece));
};

describe("redactSecretLines on a line broken inside a word", () => {
  test.each(SECRET_LINES)("hides the secret of %s", (line, secret) => {
    const shown = brokenAnywhere(line).filter((lines) =>
      showsPieceOf(secret, redactSecretLines(lines))
    );

    expect(shown).toEqual([]);
  });

  test("keeps the number of lines", () => {
    const changed = SECRET_LINES.flatMap(([line]) =>
      brokenAnywhere(line)
    ).filter((lines) => redactSecretLines(lines).length !== lines.length);

    expect(changed).toEqual([]);
  });

  test("masks the value alone and keeps the escape character", () => {
    expect(
      redactSecretLines([
        "RUN login --passw\\",
        `ord ${FAKE_VALUE} \\`,
        "  --yes",
      ])
    ).toEqual(["RUN login --passw\\", "ord *** \\", "  --yes"]);
  });

  test.each(OPEN_LINES)("leaves %s as written, broken at a blank", (line) => {
    const lineSets = brokenAtBlanks(line);

    expect(lineSets.map((lines) => redactSecretLines(lines))).toEqual(lineSets);
  });
});

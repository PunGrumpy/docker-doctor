import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactSecretLines, redactSecrets } from "../src/rules/redact-secrets";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

// BuildKit reads an `ENV` or `ARG` value up to whitespace outside quotes,
// keeps `;`, `&` and `|` in it, keeps `\"` inside a double-quoted span and
// joins a word split by a line continuation. The `--verbose` code frame
// must hide all of such a value once `no-secrets-in-env` reports it.
const PIECES = ["not-a", "real", "value"] as const;

const BOM = "\uFEFF";

// Each body is one instruction. A `⏎` is a line continuation in the middle
// of a word and a `⇥` is the escape character, both written with the escape
// character of the case.
const WORD = "password";

const BODIES = {
  arg: [
    "JWT_SECRET=not-a;real-value",
    "JWT_SECRET=not-a&real-value",
    "JWT_SECRET=not-a|real-value",
    "A=1 JWT_SECRET=not-a;real-value",
    `PGCONNINFO="host=db ${WORD}=not-a;real-value"`,
    "JWT_SECRET=not-a-re⏎al-value",
    `PGCONNINFO="host=db ${WORD}=not-a-re⏎al-value"`,
    'JWT_SECRET="not-a⇥"real-value"',
    `PGCONNINFO="host=db ${WORD}=⇥"not-a-real-value⇥""`,
  ],
  env: [
    "JWT_SECRET=not-a;real-value",
    "JWT_SECRET=not-a&real-value",
    "JWT_SECRET=not-a|real-value",
    "A=1 JWT_SECRET=not-a;real-value",
    "JWT_SECRET not-a;real-value",
    `PGCONNINFO host=db ${WORD}=not-a;real-value`,
    `PGCONNINFO host=db ${WORD}=not-a&real-value`,
    `PGCONNINFO host=db ${WORD}=not-a|real-value`,
    `PGCONNINFO="host=db ${WORD}=not-a;real-value"`,
    "JWT_SECRET=not-a-re⏎al-value",
    "JWT_SECRET not-a-re⏎al-value",
    `PGCONNINFO host=db ${WORD}=not-a-re⏎al-value`,
    `PGCONNINFO="host=db ${WORD}=not-a-re⏎al-value"`,
    'JWT_SECRET="not-a⇥"real-value"',
    `PGCONNINFO="host=db ${WORD}=⇥"not-a-real-value⇥""`,
    `PGCONNINFO host=db ${WORD}="not-a⇥"real-value"`,
  ],
} as const;

const PREFIXES = ["", "ONBUILD "] as const;

const KEYWORDS = [
  ["ENV", BODIES.env],
  ["ARG", BODIES.arg],
] as const;

type Escape = "\\" | "`";

interface Case {
  content: string;
  instructionLine: number;
}

const caseFor = (instruction: string, escapeCharacter: Escape): Case => {
  const head =
    escapeCharacter === "`"
      ? ["# escape=`", "FROM alpine:3.21"]
      : ["FROM alpine:3.21"];

  const body = instruction
    .replaceAll("⇥", escapeCharacter)
    .replaceAll("⏎", `${escapeCharacter}\n`);

  return {
    content: [...head, body, "USER nobody", ""].join("\n"),
    instructionLine: head.length + 1,
  };
};

const ESCAPES: Escape[] = ["\\", "`"];

const CASES: Case[] = [
  ...PREFIXES.flatMap((prefix) =>
    KEYWORDS.flatMap(([keyword, bodies]) =>
      bodies.flatMap((body) =>
        ESCAPES.map((escapeCharacter) =>
          caseFor(`${prefix}${keyword} ${body}`, escapeCharacter)
        )
      )
    )
  ),
  {
    content: `${BOM}ENV JWT_SECRET not-a-real-value\nFROM alpine:3.21\n`,
    instructionLine: 1,
  },
  {
    content: `${BOM}ENV JWT_SECRET=not-a;real-value\nFROM alpine:3.21\n`,
    instructionLine: 1,
  },
];

const isReported = ({ content, instructionLine }: Case): boolean =>
  runDockerfileRules(parseDockerfile(content), "Dockerfile", []).some(
    (d) =>
      d.rule === "docker-doctor/no-secrets-in-env" && d.line === instructionLine
  );

const frame = (content: string): string =>
  redactSecretLines(content.split("\n")).join("\n");

const leaks = ({ content }: Case): boolean => {
  const output = frame(content);

  return PIECES.some((piece) => output.includes(piece));
};

describe('every ENV and ARG value that holds ; & | \\" or a split word', () => {
  test("is reported by the rule", () => {
    const unreported = CASES.flatMap((c) => (isReported(c) ? [] : [c.content]));

    expect(CASES.length).toBeGreaterThan(80);
    expect(unreported).toEqual([]);
  });

  test("prints no piece of the value in the code frame", () => {
    const leaked = CASES.flatMap((c) => (leaks(c) ? [frame(c.content)] : []));

    expect(leaked).toEqual([]);
  });

  test("keeps the line count", () => {
    const changed = CASES.filter(
      ({ content }) =>
        redactSecretLines(content.split("\n")).length !==
        content.split("\n").length
    );

    expect(changed).toEqual([]);
  });
});

describe("the code frame masks only the value", () => {
  test.each([
    ["ENV JWT_SECRET=not-a;real-value", "ENV JWT_SECRET=***"],
    [
      `ENV PGCONNINFO host=db ${WORD}=not-a;real-value`,
      `ENV PGCONNINFO host=db ${WORD}=***`,
    ],
    ['ENV JWT_SECRET="not-a\\"real-value"', "ENV JWT_SECRET=***"],
    [
      `ENV PGCONNINFO="host=db ${WORD}=\\"not-a-real-value\\""`,
      `ENV PGCONNINFO="host=db ${WORD}=***"`,
    ],
    [`${BOM}ENV JWT_SECRET not-a-real-value`, `${BOM}ENV JWT_SECRET ***`],
  ])("%s", (line, expected) => {
    expect(redactSecretLines([line])).toEqual([expected]);
  });

  test("masks the tail of a value split by a line continuation", () => {
    expect(
      redactSecretLines(["ENV JWT_SECRET=not-a-re\\", "al-value", "USER app"])
    ).toEqual(["ENV JWT_SECRET=***", "", "USER app"]);
  });
});

describe("the code frame keeps text no rule reports", () => {
  test.each([
    [["RUN export API_KEY=abc&&echo ok"], ["RUN export API_KEY=***&&echo ok"]],
    [["RUN A=1; B=2"], ["RUN A=1; B=2"]],
    [["RUN JWT_SECRET=$X;echo ok"], ["RUN JWT_SECRET=$X;echo ok"]],
    [["ENV NODE_ENV production"], ["ENV NODE_ENV production"]],
    [
      ["ENV APP_HOME \\", "  /srv/app"],
      ["ENV APP_HOME \\", "  /srv/app"],
    ],
    [["ENV PATH=/a;/b"], ["ENV PATH=/a;/b"]],
    [['ENV MSG="say \\"hi\\" now"'], ['ENV MSG="say \\"hi\\" now"']],
    [
      ['ENV PGCONNINFO2="host=db user=app sslmode=require"'],
      ['ENV PGCONNINFO2="host=db user=app sslmode=require"'],
    ],
    [["ENV JWT_SECRET $JWT_SECRET"], ["ENV JWT_SECRET $JWT_SECRET"]],
    [["ENV JWT_SECRET=$JWT_SECRET;x"], ["ENV JWT_SECRET=$JWT_SECRET;x"]],
    [
      ["ENV A=1 \\", "  JWT_SECRET=$JWT_SECRET"],
      ["ENV A=1 \\", "  JWT_SECRET=$JWT_SECRET"],
    ],
  ])("%j", (lines, expected) => {
    expect(redactSecretLines(lines)).toEqual(expected);
  });
});

// Scanned files can come from a pull request, so a line built to make the
// ENV and ARG reading backtrack must not stall a scan. The bound matches
// the other whole-pipeline tests in redact-secrets.test.ts.
const ADVERSARIAL_LENGTH = 200_000;
const TIME_LIMIT_MS = 1000;

const repeat = (unit: string): string =>
  unit.repeat(Math.floor(ADVERSARIAL_LENGTH / unit.length));

const adversarialTexts = [
  { name: "escaped quotes", text: `ENV JWT_SECRET="${repeat('\\"')}` },
  {
    name: "escaped quotes in a quoted value",
    text: `ENV A="${repeat('secret=\\"')}"`,
  },
  { name: "semicolons", text: `ENV JWT_SECRET=${repeat(";")}` },
  { name: "semicolon words", text: `ENV PGCONNINFO ${repeat("secret=; ")}` },
  { name: "key= words", text: `ENV ${repeat("secret= ")}` },
  { name: "key= words in a quoted value", text: `ENV A="${repeat("k= ")}"` },
  { name: "one word of key=", text: `ARG A=${repeat("secret=")}` },
  {
    name: "escaped spaces between key= words",
    text: `ENV A="${repeat("secret=$X\\ ")}"`,
  },
  { name: "repeated ENV leads", text: repeat("ENV ENV ") },
  { name: "many ENV lines", text: repeat("ENV JWT_SECRET=a;b\n") },
  { name: "repeated ONBUILD", text: `${repeat("ONBUILD ")}ENV A=b` },
];

describe("redactSecrets on a long ENV or ARG line", () => {
  test.each(adversarialTexts)(
    "finishes 200,000 characters of $name within a second",
    ({ text }) => {
      const start = performance.now();
      redactSecrets(text);
      expect(performance.now() - start).toBeLessThan(TIME_LIMIT_MS);
    }
  );
});

const adversarialLines = [
  {
    lines: ["ENV JWT_SECRET=a\\", ...repeat("a\\\n").split("\n")],
    name: "continuation lines in a value",
  },
  {
    lines: ['ENV A="x \\', ...repeat("secret=a\\\n").split("\n"), '"'],
    name: "continuation lines in a quoted value",
  },
  {
    lines: ["ENV \\", ...repeat("\\\n").split("\n"), "JWT_SECRET a"],
    name: "continuation lines before the key",
  },
];

describe("redactSecretLines on many continued lines", () => {
  test.each(adversarialLines)(
    "finishes 200,000 characters of $name within a second",
    ({ lines }) => {
      const start = performance.now();
      redactSecretLines(lines);
      expect(performance.now() - start).toBeLessThan(TIME_LIMIT_MS);
    }
  );
});

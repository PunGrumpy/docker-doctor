import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import {
  redactDockerfileInstruction,
  redactSecretLines,
} from "../src/rules/redact-secrets";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import { fingerprintDiagnostics } from "../src/runners/fingerprint";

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

const DOCKERFILE = { dockerfile: true } as const;

const dockerfileFrame = (lines: readonly string[]): string[] =>
  redactSecretLines(lines, DOCKERFILE);

const frame = (content: string): string =>
  dockerfileFrame(content.split("\n")).join("\n");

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
        dockerfileFrame(content.split("\n")).length !==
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
    expect(dockerfileFrame([line])).toEqual([expected]);
  });

  test("masks the tail of a value split by a line continuation", () => {
    expect(
      dockerfileFrame(["ENV JWT_SECRET=not-a-re\\", "al-value", "USER app"])
    ).toEqual(["ENV JWT_SECRET=***", "", "USER app"]);
  });
});

describe("the code frame masks a quoted value inside a quoted word whole", () => {
  test.each([
    [
      `ENV PGCONNINFO="host=db ${WORD}='not-a real-value'"`,
      `ENV PGCONNINFO="host=db ${WORD}=***"`,
    ],
    [
      `ENV PGCONNINFO2='host=db ${WORD}="not-a real-value"'`,
      `ENV PGCONNINFO2='host=db ${WORD}=***'`,
    ],
    [
      `ARG PGCONNINFO="host=db ${WORD}='not-a real-value'"`,
      `ARG PGCONNINFO="host=db ${WORD}=***"`,
    ],
    [
      `ENV PGCONNINFO3="host=db ${WORD}=\\"not-a real-value\\""`,
      `ENV PGCONNINFO3="host=db ${WORD}=***"`,
    ],
  ])("%s", (line, expected) => {
    expect(dockerfileFrame([line])).toEqual([expected]);
  });
});

describe("a word that opens with a quote has no key of its own", () => {
  test.each([
    [
      'ENV APP_CONF "my_secret=false host=db"',
      'ENV APP_CONF "my_secret=false host=db"',
    ],
    [
      `ENV PGCONNINFO "${WORD}=not-a-real-value host=db"`,
      `ENV PGCONNINFO "${WORD}=*** host=db"`,
    ],
    [
      `ENV PGCONNINFO '${WORD}=not-a-real-value host=db'`,
      `ENV PGCONNINFO '${WORD}=*** host=db'`,
    ],
    [`ENV A="${WORD}=not-a-real-value host=db"`, `ENV A="${WORD}=*** host=db"`],
    [`ARG A="${WORD}=not-a-real-value host=db"`, `ARG A="${WORD}=*** host=db"`],
  ])("%s", (line, expected) => {
    expect(dockerfileFrame([line])).toEqual([expected]);
  });
});

describe("an inner key= with no value ends the text", () => {
  test.each([
    "ENV JAVA_OPTS=-Xmx512m\\ -Dfoo=",
    'ENV A="foo"bar=',
    "ENV A=x\\ y=",
    'ARG A="foo"bar=',
    'ENV A "foo"bar=',
    'ENV A="x=',
    'ENV A "x=',
    "ENV A=foo=bar\\ baz=",
  ])("%s", (line) => {
    expect(dockerfileFrame([line])).toEqual([line]);
    expect(redactDockerfileInstruction(line)).toBe(line);
  });

  test("an unclosed quote after a secret", () => {
    const line = `ENV A="host=db ${WORD}=not-a-real-value x=`;
    const expected = `ENV A="host=db ${WORD}=*** x=`;

    expect(dockerfileFrame([line])).toEqual([expected]);
    expect(redactDockerfileInstruction(line)).toBe(expected);
  });
});

describe("an escaped quote does not end an inner quoted value", () => {
  test.each([
    [
      `ENV PGCONNINFO='host=db ${WORD}="not-a \\" real-value"'`,
      `ENV PGCONNINFO='host=db ${WORD}=***'`,
    ],
    [
      `ENV PGCONNINFO="host=db ${WORD}='not-a \\' real-value'"`,
      `ENV PGCONNINFO="host=db ${WORD}=***"`,
    ],
    [
      `ENV PGCONNINFO="host=db ${WORD}=\\"not-a \\\\\\" real-value\\""`,
      `ENV PGCONNINFO="host=db ${WORD}=***"`,
    ],
    [
      `ENV PGCONNINFO="host=db ${WORD}='not-a \\"real's value\\"'"`,
      `ENV PGCONNINFO="host=db ${WORD}=***"`,
    ],
  ])("%s", (line, expected) => {
    expect(dockerfileFrame([line])).toEqual([expected]);
  });
});

const fingerprintOf = (value: string): string => {
  const content = [
    "# escape=`",
    "FROM alpine:3.21",
    `ENV JWT_SECRET="not-a\`" ${value}"`,
    "USER nobody",
    "",
  ].join("\n");

  const diagnostics = runDockerfileRules(
    parseDockerfile(content),
    "Dockerfile",
    []
  ).filter((d) => d.rule === "docker-doctor/no-secrets-in-env");

  return fingerprintDiagnostics(diagnostics, { Dockerfile: content })
    .map((d) => d.fingerprint)
    .join(",");
};

describe("the fingerprint reads a value with the file's escape character", () => {
  test("stays the same when the secret is rotated", () => {
    const first = fingerprintOf("real-value-1");

    expect(first).not.toBe("");
    expect(fingerprintOf("real-value-2")).toBe(first);
  });
});

// Each case prints what the shell reading printed before the ENV and ARG
// pass, so its fingerprint stays the same.
const SIBLING_CASES = [
  [
    `ENV PGCONNINFO="host=db ${WORD}='not-a-real-value' user='app'"`,
    `ENV PGCONNINFO="host=db ${WORD}=*** user='app'"`,
  ],
  [
    `ARG PGCONNINFO="host=db ${WORD}='not-a-real-value' user='app'"`,
    `ARG PGCONNINFO="host=db ${WORD}=*** user='app'"`,
  ],
  [
    `ONBUILD ENV PGCONNINFO="host=db ${WORD}='not-a-real-value' user='app'"`,
    `ONBUILD ENV PGCONNINFO="host=db ${WORD}=*** user='app'"`,
  ],
  [
    `ENV PGCONNINFO "host=db ${WORD}='not-a-real-value' user='app'"`,
    `ENV PGCONNINFO "host=db ${WORD}=*** user='app'"`,
  ],
  [
    `ENV PGCONNINFO='host=db ${WORD}="not-a-real-value" user="app" port="5432"'`,
    `ENV PGCONNINFO='host=db ${WORD}=*** user="app" port="5432"'`,
  ],
  [
    `ENV PGCONNINFO="host=db ${WORD}='not-a-real-value-1' user='app' token='not-a-real-value-2' port='5432'"`,
    `ENV PGCONNINFO="host=db ${WORD}=*** user='app' token=*** port='5432'"`,
  ],
  [
    `ENV PGCONNINFO="host=db ${WORD}='not-a-real-value' note=it's_ok host=prod"`,
    `ENV PGCONNINFO="host=db ${WORD}=*** note=it's_ok host=prod"`,
  ],
  [
    `ENV PGCONNINFO "host=db ${WORD}='not-a-real-value'"`,
    `ENV PGCONNINFO "host=db ${WORD}=***"`,
  ],
  [
    `ENV PGCONNINFO 'host=db ${WORD}="not-a-real-value"'`,
    `ENV PGCONNINFO 'host=db ${WORD}=***'`,
  ],
] as const;

describe("a quoted inner value ends at its closer", () => {
  test.each(SIBLING_CASES)("%s", (line, expected) => {
    expect(dockerfileFrame([line])).toEqual([expected]);
    expect(redactDockerfileInstruction(line)).toBe(expected);
  });

  test("under a backtick escape", () => {
    const [[line, expected]] = SIBLING_CASES;

    expect(dockerfileFrame(["# escape=`", line])).toEqual([
      "# escape=`",
      expected,
    ]);
    expect(redactDockerfileInstruction(line, "`")).toBe(expected);
  });
});

describe("text that is not an ENV or ARG instruction keeps the shell reading", () => {
  test("a heredoc body line that starts with env or ARG", () => {
    expect(
      dockerfileFrame([
        "FROM alpine:3.21",
        "RUN <<EOF",
        "env API_KEY=abc;echo ok",
        "ARG API_KEY=abc;echo ok",
        "EOF",
      ])
    ).toEqual([
      "FROM alpine:3.21",
      "RUN <<EOF",
      "env API_KEY=***;echo ok",
      "ARG API_KEY=***;echo ok",
      "EOF",
    ]);
  });

  test("a Compose command block", () => {
    const lines = [
      "services:",
      "  app:",
      "    command: |",
      "      env API_KEY=abc;echo ok",
    ];

    expect(redactSecretLines(lines).at(-1)).toBe(
      "      env API_KEY=***;echo ok"
    );
  });

  test("a lower-case env instruction is still masked whole", () => {
    expect(
      dockerfileFrame(["FROM alpine:3.21", "env API_KEY=not-a;real-value"])
    ).toEqual(["FROM alpine:3.21", "env API_KEY=***"]);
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
    expect(dockerfileFrame(lines)).toEqual(expected);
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
  {
    name: "quoted inner values under secret keys",
    text: `ENV A="${repeat("secret='$X' ")}"`,
  },
  {
    name: "escaped quotes in inner values",
    text: `ENV A="${repeat("secret='\\\\' ")}"`,
  },
  { name: "inner keys with no value", text: `ENV A="${repeat("x= ")}` },
  { name: "repeated ENV leads", text: repeat("ENV ENV ") },
  { name: "many ENV lines", text: repeat("ENV JWT_SECRET=a;b\n") },
  { name: "repeated ONBUILD", text: `${repeat("ONBUILD ")}ENV A=b` },
];

describe("redactDockerfileInstruction on a long ENV or ARG line", () => {
  test.each(adversarialTexts)(
    "finishes 200,000 characters of $name within a second",
    ({ text }) => {
      const start = performance.now();
      redactDockerfileInstruction(text);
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
      dockerfileFrame(lines);
      expect(performance.now() - start).toBeLessThan(TIME_LIMIT_MS);
    }
  );
});

// A fixed seed keeps the generated lines the same on every run.
const seededRandom = (seed: number): (() => number) => {
  let state = seed;

  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;

    return state / 2_147_483_648;
  };
};

const FUZZ_TOKENS = [
  "A",
  "=",
  " ",
  '"',
  "'",
  "\\",
  "`",
  ";",
  "secret",
  WORD,
  "\n",
  "\t",
];

const FUZZ_LEADS = ["ENV ", "ARG ", "env ", "ONBUILD ENV ", "ENV A ", "ENV A="];

const FUZZ_CASES = 3000;

const fuzzInstructions = (): string[] => {
  const random = seededRandom(358);

  const pick = <T>(items: readonly T[]): T =>
    items[Math.floor(random() * items.length)];

  return Array.from({ length: FUZZ_CASES }, () => {
    const length = 1 + Math.floor(random() * 12);
    const tokens = Array.from({ length }, () => pick(FUZZ_TOKENS));

    return `${pick(FUZZ_LEADS)}${tokens.join("")}`;
  });
};

describe("generated ENV and ARG lines", () => {
  const instructions = fuzzInstructions();

  test.each(["\\", "`"] as const)(
    "are masked without an error under the %s escape",
    (escapeCharacter) => {
      const head =
        escapeCharacter === "`"
          ? ["# escape=`", "FROM alpine:3.21"]
          : ["FROM alpine:3.21"];

      const failures = instructions.flatMap((instruction) => {
        const lines = [...head, ...instruction.split("\n"), "USER nobody"];

        try {
          const masked = dockerfileFrame(lines);
          redactDockerfileInstruction(instruction.replaceAll("\n", " "));

          return masked.length === lines.length ? [] : [instruction];
        } catch (error) {
          return [`${instruction}: ${String(error)}`];
        }
      });

      expect(failures).toEqual([]);
    }
  );
});

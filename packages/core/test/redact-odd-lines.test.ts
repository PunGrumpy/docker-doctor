import { describe, expect, test } from "bun:test";

import { readDockerfileIgnores } from "../src/parsers/dockerfile-ignores";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactComposeLines } from "../src/rules/redact-compose";
import { redactSecretLines } from "../src/rules/redact-secrets";
import { applyIgnores } from "../src/runners/apply-ignores";
import { leastCpuMilliseconds } from "./cpu-time";

const FAKE_VALUE = ["Fk3v4", "lu3Zq9"].join("");

const environment = (...lines: readonly string[]): string[] => [
  "services:",
  " a:",
  "  environment:",
  ...lines,
];

const inComment = (comment: string): string[] =>
  environment("  - A=b", ` # ${comment}`);

// What the frame shows of each line that it changes. Each `·` is where a password goes.
const changedLines = (
  redact: (lines: readonly string[]) => string[],
  written: readonly string[]
): string[] => {
  const lines = written.map((line) => line.replaceAll("·", FAKE_VALUE));

  return redact(lines).filter((line, index) => line !== lines[index]);
};

describe("the code frame of a Dockerfile hides", () => {
  test.each([
    [
      "all words of a pair up to the end of its string",
      ['RUN X="Pwd=two ·" make'],
      ['RUN X="Pwd=***" make'],
    ],
    [
      "a pair that ends at a quote outside of a string",
      ['RUN make ;Pwd=two",·'],
      ["RUN make ;Pwd=***"],
    ],
    [
      "only the password of an Oracle address",
      ["RUN DSN=jdbc:oracle:thin:app/·@//db make"],
      ["RUN DSN=jdbc:oracle:thin:app/***@//db make"],
    ],
    [
      "a password with a blank in a URL in a comment",
      ["# X=postgres://app:two ·@db/a"],
      ["# X=postgres://***@db/a"],
    ],
    [
      "the rest of a commented YAML setting behind a sign of the shell",
      ["# A_TOKEN: two - $P{·"],
      ["# A_TOKEN: ***"],
    ],
    [
      "a password with a comma in an ignore comment",
      ["# docker-doctor-ignore A_TOKEN: two,·"],
      ["# docker-doctor-ignore A_TOKEN: ***"],
    ],
    [
      "a password with a blank behind two ignore comments on one line",
      ["# docker-doctor-ignore x -- docker-doctor-ignore y {A_TOKEN: two ·"],
      ["# docker-doctor-ignore x -- docker-doctor-ignore y {A_TOKEN: ***"],
    ],
    [
      "a secret that a comment repeats",
      ["ENV A_TOKEN=·", "# not · now"],
      ["ENV A_TOKEN=***", "# not *** now"],
    ],
    [
      "a secret that a comment repeats at the end of a sentence",
      ["ENV A_TOKEN=·", "# not ·."],
      ["ENV A_TOKEN=***", "# not ***"],
    ],
    [
      "a pair whose password starts with an escaped variable",
      ["RUN X='Server=db;Pwd=$$·;' make"],
      ["RUN X='Server=db;Pwd=***;' make"],
    ],
  ])("%s", (_name, written, shown) => {
    expect(changedLines(redactSecretLines, ["FROM a", ...written])).toEqual(
      shown
    );
  });
});

describe("the code frame of a Dockerfile keeps", () => {
  test.each([
    ["the name of a second ARG", ["ARG A_TOKEN=· NODE_ENV"], "NODE_ENV"],
    [
      "the digest of an image in a comment",
      [`# FROM node@sha256:${"a1".repeat(32)}`],
      `node@sha256:${"a1".repeat(32)}`,
    ],
    [
      "a long word without a digit in a comment",
      ["# the internationalization of names"],
      "internationalization",
    ],
    [
      "a list below another key than the secret one",
      ["COPY <<EOF /a", "password:", "name:", "  - app", "EOF"],
      "  - app",
    ],
  ])("%s", (_name, written, kept) => {
    const lines = written.map((line) => line.replaceAll("·", FAKE_VALUE));
    const shown = redactSecretLines(["FROM a", ...lines]).join("\n");

    expect(shown).toContain(kept);
    expect(shown).not.toContain(FAKE_VALUE);
  });
});

describe("the code frame of a Compose file hides", () => {
  test.each([
    [
      "a password with a blank at the end of a query",
      environment("   X: jdbc:postgresql://db/a?user=a&password=two ·"),
      ["   X: jdbc:postgresql://db/a?***"],
    ],
    [
      "an argument that is written as a key without a value",
      ["services:", " a:", "  command:", "   - --password", "   - ? ·"],
      ["   - ***"],
    ],
    [
      "each text below a secret key",
      environment("   A_TOKEN:", "    a:", "     b: ·"),
      ["    ***:", "     ***: ***"],
    ],
    [
      "each text below an entry with a secret name",
      environment("   - A_TOKEN=a:", "      - ·"),
      ["   - A_TOKEN=***", "      - ***"],
    ],
    [
      "a block of settings in capitals",
      [
        "services:",
        " a:",
        "  Environment:",
        "   - X=postgres://app:two ·@db/a",
      ],
      ["   - X=postgres://***@db/a"],
    ],
    [
      "a text behind an empty variable",
      environment(`   - "A_TOKEN=\${P:-}://·"`),
      ['   - "A_TOKEN=***'],
    ],
    [
      "all of an entry whose equals sign can be an escape",
      environment(String.raw`   "X\x3D· b=c": 1`),
      ['   "***'],
    ],
    [
      "the value of a secret",
      ["x-a:", " A_TOKEN:", "  value: ·"],
      ["  value: ***"],
    ],
    [
      "a setting in a commented mapping",
      inComment('{X: "a", A_TOKEN: two ·}'),
      [' # {X: "a", A_TOKEN: ***}'],
    ],
    [
      "a commented secret name with an escape",
      inComment(String.raw`- "A_TOK\x45N=·"`),
      [String.raw` # - "A_TOK\x45N=***"`],
    ],
    [
      "a commented pair behind other names",
      inComment("Pwd=Pwd=Pwd=$P·"),
      [" # Pwd=Pwd=***"],
    ],
    [
      "a commented flag whose value holds a comment sign",
      inComment('run: app --password "two #·"'),
      [" # run: app --password ***"],
    ],
    [
      "a commented URL whose password holds a brace",
      inComment("[A=postgres://app:two{·@db/app]"),
      [" # [A=***@db/app]"],
    ],
    [
      "the end of a string that a comment sign cuts",
      environment(
        "   - ConnectionStrings__Default\u200B='Authorization: Bearer two #·'"
      ),
      ["   - ConnectionStrings__Default\u200B=*** ***'"],
    ],
    ["a commented ENV", inComment("ENV A_TOKEN ·"), [" # ENV A_TOKEN ***"]],
    [
      "a secret that a comment on another line repeats",
      environment("   A_TOKEN: ·", "# not · now"),
      ["   A_TOKEN: ***", "# not *** now"],
    ],
    [
      "a pair with signs behind it under any key",
      ["services:", " a:", String.raw`  x-a: Pwd=·=\@`],
      ["  x-a: Pwd=***"],
    ],
  ])("%s", (_name, written, shown) => {
    expect(changedLines(redactComposeLines, written)).toEqual(shown);
  });
});

test.each([
  ["a name in front of a switch", environment("   'A_TOKEN: true': a")],
  ["a variable that gives a secret", ["secrets:", " a:", "  environment: DB"]],
])("the code frame of a Compose file keeps %s", (_name, lines) => {
  expect(redactComposeLines(lines)).toEqual(lines);
});

test("a token in a file whose lines end in a carriage return is hidden", () => {
  const line = `services:\r a:\r  environment:\r   - A=b # use ConnectionStrings__Default='Authorization: Bearer ${FAKE_VALUE}' here`;

  expect(redactComposeLines([line]).join("")).not.toContain(FAKE_VALUE);
});

const MARKER = "docker-doctor-ignore x -- ";

test("an ignore comment that repeats itself is read in a loop", () => {
  const comment = `# ${MARKER.repeat(24_000)}`;
  let shown: string[] = [];

  const milliseconds = leastCpuMilliseconds(() => {
    shown = redactSecretLines([`${comment}TOKEN=${FAKE_VALUE}`]);
  }, 1000);

  expect(shown).toEqual([`${comment}TOKEN=***`]);
  expect(milliseconds).toBeLessThan(1000);
});

test("the reason of a comment that repeats itself is read", () => {
  const content = [
    "FROM a",
    `# docker-doctor-ignore no-root-user -- ${MARKER.repeat(5000)}TOKEN=${FAKE_VALUE}`,
    "RUN ls",
  ].join("\n");

  const { suppressed } = applyIgnores(
    [
      {
        file: "Dockerfile",
        help: "",
        line: 3,
        message: "",
        rule: "docker-doctor/no-root-user",
        severity: "warning",
      },
    ],
    new Map([
      ["Dockerfile", readDockerfileIgnores(content, parseDockerfile(content))],
    ])
  );

  expect(JSON.stringify(suppressed)).not.toContain(FAKE_VALUE);
});

import { describe, expect, test } from "bun:test";

import { redactComposeLines } from "../src/rules/redact-compose";
import { redactSecretLines } from "../src/rules/redact-secrets";
import { createRandom } from "./random";

const FAKE_VALUE = "Fk3v4lu3Zq9Xw7";
const BASE = "FROM alpine:3.21";

const ABOVE = [
  "services:",
  "  web:",
  "    build:",
  "      dockerfile_inline: |",
];

const INDENT = " ".repeat(8);

// Compose reads `$$` as `$`, so this is how a Compose file writes the Dockerfile.
const maskInline = (lines: readonly string[]): string[] =>
  redactComposeLines([
    ...ABOVE,
    ...lines.map((line) => `${INDENT}${line.split("$").join("$$")}`),
  ])
    .slice(ABOVE.length)
    .map((line) => line.slice(INDENT.length).split("$$").join("$"));

describe("the Dockerfile in a Compose file", () => {
  test.each([
    [
      [BASE, `env DB_PASSWORD=ab;${FAKE_VALUE} MODE=prod`],
      [BASE, "env DB_PASSWORD=*** MODE=prod"],
    ],
    [
      [BASE, `onbuild arg DB_PASSWORD=ab;${FAKE_VALUE}`],
      [BASE, "onbuild arg DB_PASSWORD=***"],
    ],
    [
      [BASE, `Env DSN="host=db;password=ab&${FAKE_VALUE}"`],
      [BASE, 'Env DSN="host=db;password=***"'],
    ],
    [
      ["# escape=`", BASE, "ENV DB_PASS`", `WORD=ab;${FAKE_VALUE}`],
      ["# escape=`", BASE, "ENV DB_PASS`", "***"],
    ],
    [
      [BASE, "RUN true \\", "  && false", `env DB_PASSWORD=ab;${FAKE_VALUE}`],
      [BASE, "RUN true \\", "  && false", "env DB_PASSWORD=***"],
    ],
    [
      [BASE, `ARG PG=${FAKE_VALUE}`, "ENV PGPASSWORD=$PG A=1"],
      [BASE, "ARG PG=***", "ENV PGPASSWORD=*** A=1"],
    ],
    [
      [BASE, `RUN echo $A $B && login --password ${FAKE_VALUE} $C`],
      [BASE, "RUN echo $A $B && login --password *** $C"],
    ],
  ])("%j is hidden", (lines, masked) => {
    expect(maskInline(lines)).toEqual(masked);
  });

  test.each([
    [
      "is in quotes",
      [
        `services: {web: {build: {dockerfile_inline: "${BASE}\\nenv DB_PASSWORD=ab;${FAKE_VALUE}\\n"}}}`,
      ],
    ],
    [
      "stands behind an alias",
      [
        "x-dockerfile: &dockerfile |",
        `  ${BASE}`,
        `  env DB_PASSWORD=ab;${FAKE_VALUE}`,
        "services:",
        "  web:",
        "    build:",
        "      dockerfile_inline: *dockerfile",
      ],
    ],
  ])("one that %s is read too", (_name, lines) => {
    const masked = redactComposeLines(lines).join("\n");

    expect(masked).toContain("env DB_PASSWORD=***");
    expect(masked).not.toContain(FAKE_VALUE);
  });

  test("a script outside it keeps what follows a `;`", () => {
    const lines = [
      "services:",
      "  web:",
      "    command: |",
      "      env API_TOKEN=ab1cd2;./start",
    ];

    expect(redactComposeLines(lines).at(-1)).toBe(
      "      env API_TOKEN=***;./start"
    );
  });

  test.each([1, 2, 3, 4])(
    "hides each value that its own frame hides, seed %i",
    (seed) => {
      const roll = createRandom(seed);

      const pick = (from: readonly string[]): string =>
        from[Math.floor(roll() * from.length)];

      const text = (): string =>
        Array.from({ length: Math.floor(roll() * 4) }, () =>
          pick([
            "ab",
            ";",
            "&",
            "|",
            '"',
            "'",
            "\\",
            "`",
            " ",
            "\\\n",
            "`\n",
            "$",
            "$X",
            `\${X:-ab}`,
          ])
        ).join("");

      const instruction = (): string =>
        [
          pick(["env ", "ENV ", "Env ", "arg ", "label ", "onbuild env "]),
          pick(["DB_PASSWORD=", "DB_PASS\\\nWORD=", "DSN=a;password="]),
          text(),
          FAKE_VALUE,
          text(),
        ].join("");

      let hidden = 0;

      for (let round = 0; round < 200; round += 1) {
        const lines = [
          pick(["# escape=`", "# note"]),
          BASE,
          pick(["ARG X=ab", `ARG X=${FAKE_VALUE}`]),
          instruction(),
        ]
          .join("\n")
          .split("\n");

        if (!redactSecretLines(lines).join("\n").includes(FAKE_VALUE)) {
          hidden += 1;

          expect(maskInline(lines).join("\n")).not.toContain(FAKE_VALUE);
        }
      }

      expect(hidden).toBeGreaterThan(70);
    }
  );
});

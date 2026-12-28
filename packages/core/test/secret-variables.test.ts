import { describe, expect, test } from "bun:test";

import { parseCompose, readComposeFile } from "../src/parsers/compose-parser";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactComposeLines } from "../src/rules/redact-compose";
import { redactSecretLines } from "../src/rules/redact-secrets";
import {
  runComposeFiles,
  runComposeRules,
} from "../src/runners/compose-runner";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import type { Diagnostic } from "../src/types/index";
import { cpuMilliseconds } from "./cpu-time";
import { createRandom } from "./random";

const SECRET = "Hunter2Zq9Xw";

const SECRET_RULES: ReadonlySet<string> = new Set([
  "docker-doctor/no-plaintext-secrets",
  "docker-doctor/no-secrets-in-env",
]);

const secretFindings = (diagnostics: readonly Diagnostic[]): Diagnostic[] =>
  diagnostics.filter(({ rule }) => SECRET_RULES.has(rule));

const checkDockerfile = (text: string): Diagnostic[] =>
  secretFindings(runDockerfileRules(parseDockerfile(text), "Dockerfile", []));

const checkCompose = (text: string): Diagnostic[] =>
  secretFindings(
    runComposeRules(parseCompose(text, "compose.yml"), "compose.yml")
  );

// The `.env` file of `${X:+word}` and `${Y:-word}`.
const checkComposeWithDotenv = (text: string): Diagnostic[] => {
  const compose = readComposeFile(text, "compose.yml");
  const dotenv = new Map([["X", "1"]]);

  return secretFindings(
    runComposeFiles([{ compose, dotenv, file: "compose.yml" }]).get(
      "compose.yml"
    ) ?? []
  );
};

const inStage = (lines: string): string => `FROM alpine:3.21\n${lines}\n`;

const inService = (key: string, value: string): string =>
  `services:\n  web:\n    environment:\n      ${key}: ${JSON.stringify(value)}\n`;

describe("the literal text beside the variables of a value", () => {
  const REPORTED = [
    ["DB_PASSWORD", `\${X:-${SECRET}}`],
    ["DB_PASSWORD", `\${X:-\${Y:-${SECRET}}}`],
    ["DB_PASSWORD", `\${X}\${Y:-${SECRET}}`],
    ["DB_PASSWORD", `\${X}${SECRET}`],
    ["DB_PASSWORD", `\${X}-${SECRET}`],
    ["DB_PASSWORD", `${SECRET}\${X}`],
    ["DATABASE_URL", `postgres://app:\${X:-${SECRET}}@db/app`],
    ["DATABASE_URL", `postgres://\${U}:\${X}${SECRET}@db/app`],
    ["DB_PASSWORD", `pa$sword${SECRET}`],
    ["DB_PASSWORD", `{${SECRET}`],
    ["DB_PASSWORD", `${SECRET}-\${X}`],
    ["DB_PASSWORD", `${SECRET} \${X}`],
    ["DB_PASSWORD", `\${X}: ${SECRET} b`],
    ["AUTH_HEADER", `Bearer ${SECRET}.\${X}`],
  ];

  test.each(REPORTED)("is reported in %s=%s", (key, value) => {
    expect(checkDockerfile(inStage(`ENV ${key}="${value}"`))).toHaveLength(1);
    expect(checkCompose(inService(key, value))).toHaveLength(1);
  });

  const SILENT = [
    ["AUTH_HEADER", `Bearer \${API_TOKEN}`],
    ["BASIC_AUTH", `admin:\${PW}`],
    ["API_TOKEN", `acme_\${TOKEN}`],
    ["API_TOKEN", `acme_production1_\${TOKEN}`],
    ["AUTH_CREDENTIALS", `\${DIR}/ServiceAccount1.json`],
    ["API_TOKEN", `\${ID} \${TOKEN}`],
    ["DB_PASSWORD", `\${X:-}`],
    ["DB_PASSWORD", `\${X:?set it in .env}`],
    ["DB_PASSWORD", `\${X:-\${Y}}`],
    ["DB_CREDENTIALS", `\${DIR}/credentials.json`],
    ["DB_PASSWORD", "<your-password>"],
    ["DB_PASSWORD", "{{ password }}"],
    ["DATABASE_URL", `postgres://\${U:-app}:\${PW}@db/app`],
    ["DATABASE_URL", "postgres://app:<password>@db/app"],
  ];

  test.each(SILENT)("is no secret in %s=%s", (key, value) => {
    expect(checkDockerfile(inStage(`ENV ${key}="${value}"`))).toEqual([]);
    expect(checkCompose(inService(key, value))).toEqual([]);
  });
});

describe("a value that a line above sets", () => {
  test.each([
    `ARG SEED=${SECRET}\nENV DB_PASSWORD=$SEED`,
    `ARG SEED=${SECRET}\nENV DB_PASSWORD=x-\${SEED}-y`,
    `ENV SEED=${SECRET}\nENV DB_PASSWORD="$SEED"`,
    `ARG SEED=${SECRET}\nENV COPY=$SEED\nENV DB_PASSWORD=$COPY`,
    `ARG SEED=${SECRET}\nENV URL=postgres://app:$SEED@db/app`,
    `ARG SEED=${SECRET}\nENV URL postgres://app:$SEED@db/app`,
    `ENV SEED=${SECRET}\nFROM scratch\nENV A=b\nFROM alpine:3.21 AS b\nENV SEED=${SECRET}\nFROM b\nENV DB_PASSWORD=$SEED`,
  ])(
    "is reported once where it is a password, and hidden above: %j",
    (lines) => {
      const text = inStage(lines);
      const findings = checkDockerfile(text);

      expect(findings).toHaveLength(1);
      expect(JSON.stringify(findings)).not.toContain(SECRET);

      const shown = redactSecretLines(text.split("\n")).join("\n");

      const unused =
        text.startsWith("FROM alpine:3.21\nENV SEED") &&
        lines.includes("scratch");

      expect(shown.split(SECRET)).toHaveLength(unused ? 2 : 1);
    }
  );

  test("hides an ARG above the first FROM too", () => {
    const text = `ARG SEED=${SECRET}\nFROM alpine:3.21\nARG SEED\nENV DB_PASSWORD=$SEED\n`;

    expect(checkDockerfile(text).map(({ line }) => line)).toEqual([4]);
    expect(redactSecretLines(text.split("\n")).join("\n")).not.toContain(
      SECRET
    );
  });

  test.each([
    `ARG SEED=${SECRET}\nFROM alpine:3.21\nENV DB_PASSWORD=$SEED`,
    `FROM alpine:3.21\nENV DB_PASSWORD=$SEED\nARG SEED=${SECRET}`,
    `FROM alpine:3.21\nENV SEED=${SECRET} DB_PASSWORD=$SEED`,
    `FROM alpine:3.21\nARG SEED=${SECRET}\nFROM alpine:3.21\nENV DB_PASSWORD=$SEED`,
    `FROM alpine:3.21\nARG SEED=${SECRET}\nARG SEED\nENV DB_PASSWORD='$SEED'`,
    `FROM alpine:3.21\nARG SEED\nENV DB_PASSWORD=$SEED`,
  ])("is not known where BuildKit does not see it: %j", (text) => {
    expect(checkDockerfile(`${text}\n`)).toEqual([]);
  });

  test.each([
    [`ENV SEED=\nARG SEED=${SECRET}`, 1],
    [`ENV SEED=${SECRET}\nARG SEED=`, 0],
    [`ARG SEED=${SECRET}\nENV SEED=`, 0],
    [`ENV SEED=${SECRET}\nARG SEED`, 1],
    [`ARG SEED=${SECRET}\nARG SEED`, 1],
  ])("comes from the last line that sets it: %j", (lines, count) => {
    const text = inStage(`${lines}\nENV DB_PASSWORD=$SEED`);

    expect(checkDockerfile(text)).toHaveLength(count);
  });

  test("comes from the ARG above the first FROM that a later ARG names", () => {
    const text = `ARG SEED=${SECRET}\n${inStage("ENV SEED=\nARG SEED\nENV DB_PASSWORD=$SEED")}`;

    expect(checkDockerfile(text)).toHaveLength(1);
  });

  test("is shown when the line that refers to it holds no secret", () => {
    const lines = ["FROM a:1", "ARG STAGE=production", "ENV MODE=$STAGE"];

    expect(redactSecretLines(lines)).toEqual(lines);
  });

  test("has one finding when its own line is reported", () => {
    const text = inStage(
      `ARG DB_PASSWORD=${SECRET}\nENV DB_PASSWORD=$DB_PASSWORD\nENV URL=postgres://app:$DB_PASSWORD@db/app`
    );

    expect(checkDockerfile(text).map(({ line }) => line)).toEqual([2]);
  });
});

const PARTS = [
  SECRET,
  SECRET,
  `\${X}`,
  "$X",
  `\${X:-${SECRET}}`,
  `\${X-${SECRET}}`,
  `\${X:+${SECRET}}`,
  `\${X:-\${Y:-${SECRET}}}`,
  "$$",
  "\\$",
  "-",
  "}",
  "{",
  "ab ",
  "'",
  '\\"',
];

const PLACES: readonly (readonly [string, (value: string) => string])[] = [
  ["DB_PASSWORD", (value) => value],
  ["DATABASE_URL", (value) => `postgres://app:${value}@db/app`],
];

const KINDS = [
  {
    kind: "Dockerfile",
    report: checkDockerfile,
    show: redactSecretLines,
    write: (key: string, value: string) => inStage(`ENV ${key}="${value}"`),
  },
  {
    kind: "Compose file",
    report: checkCompose,
    show: redactComposeLines,
    write: inService,
  },
  {
    kind: "Compose file with a .env file",
    report: checkComposeWithDotenv,
    show: redactComposeLines,
    write: inService,
  },
];

describe("a value of literals and variables in any order", () => {
  test.each(KINDS)(
    "is never shown when it is reported in a $kind",
    ({ report, show, write }) => {
      const roll = createRandom(7);
      let reports = 0;

      const pick = <T>(items: readonly T[]): T =>
        items[Math.floor(roll() * items.length)];

      for (let round = 0; round < 800; round += 1) {
        const [key, place] = pick(PLACES);

        const parts = Array.from({ length: 1 + Math.floor(roll() * 5) }, () =>
          pick(PARTS)
        );

        const text = write(key, place(parts.join("")));
        const findings = report(text);

        if (findings.length > 0) {
          reports += 1;

          const shown = show(text.split("\n")).join("\n");

          expect({
            leaks: `${shown}${JSON.stringify(findings)}`.includes(SECRET),
            shown,
            text,
          }).toEqual({ leaks: false, shown, text });
        }
      }

      expect(reports).toBeGreaterThan(300);
    }
  );
});

test.each([
  ["nested defaults", `ENV DB_PASSWORD=${"${X:-".repeat(40_000)}`],
  [
    "references",
    `ARG A=${"a".repeat(200)}\nENV DB_PASSWORD=${"$A".repeat(100_000)}`,
  ],
  [
    "lines that double a value",
    Array.from(
      { length: 5000 },
      (_, at) => `ENV V${at + 1}=$V${at}$V${at}`
    ).join("\n"),
  ],
  [
    "stages on top of each other",
    Array.from(
      { length: 5000 },
      (_, at) => `FROM s${at} AS s${at + 1}\nENV V${at}=a`
    ).join("\n"),
  ],
])("reads %s in linear time", (_, lines) => {
  const instructions = parseDockerfile(inStage(lines));

  expect(
    cpuMilliseconds(() => {
      runDockerfileRules(instructions, "Dockerfile", []);
    })
  ).toBeLessThan(3000);
});

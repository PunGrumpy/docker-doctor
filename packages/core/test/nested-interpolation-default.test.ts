import { describe, expect, test } from "bun:test";

import { parseCompose } from "../src/parsers/compose-parser";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { readDockerfileValue } from "../src/parsers/variable-value";
import { applyFoldsAndDefaults } from "../src/rules/compose-mounts";
import { noPlaintextSecrets } from "../src/rules/compose-security";
import { redactSecrets } from "../src/rules/redact-secrets";
import { isLiteralSecret } from "../src/rules/secret-keywords";
import { noSecretsInEnv } from "../src/rules/security";
import { leastCpuMilliseconds } from "./cpu-time";

const isLiteralSecretValue = (value: string): boolean =>
  isLiteralSecret(readDockerfileValue(value, { escapeCharacter: "\\" }).text);

const composeSecrets = (value: string) =>
  noPlaintextSecrets.check(
    parseCompose(
      `services:\n  db:\n    environment:\n      DB_PASSWORD: "${value}"\n`,
      "compose.yml"
    ),
    "compose.yml"
  );

const envSecrets = (value: string) =>
  noSecretsInEnv.check(
    parseDockerfile(`FROM alpine:3.21\nENV DB_PASSWORD=${value}\n`),
    "Dockerfile"
  );

describe("a nested interpolation default under a secret key", () => {
  test.each([
    `\${A:-\${B:-FAKEpassword}}`,
    `\${A-\${B:-\${C:-FAKEpassword}}}`,
    `\${A:-FAKE\${B:-password}}`,
  ])("%s is reported and masked", (value) => {
    expect(composeSecrets(value)).toHaveLength(1);
    expect(envSecrets(value)).toHaveLength(1);
    expect(redactSecrets(`DB_PASSWORD=${value}`)).toBe("DB_PASSWORD=***");
  });

  test.each([
    `\${A:-\${B}}`,
    `\${A:-\${B:-}}`,
    `\${A:-$B}`,
    `\${A:-\${B:-$C}}`,
    `\${A:-\${B:?set it}}`,
    `\${A:-\${B+other-word}}`,
    `\${A:-app}:\${B:-\${C}}`,
  ])("%s holds no literal secret", (value) => {
    expect(isLiteralSecretValue(value)).toBe(false);
    expect(composeSecrets(value)).toHaveLength(0);
  });
});

test("an alternative value is not read as a default", () => {
  expect(applyFoldsAndDefaults(`\${A+other-word}`)).toBe(`\${A+other-word}`);
});

// A value from a scanned file can be built to make a pattern rescan to its end
// from every start, so 200,000 characters must stay fast.
const ADVERSARIAL_LENGTH = 200_000;
const TIME_LIMIT_MS = 50;
const OPEN_DEFAULT = "${A:-";
const NESTING = Math.floor(ADVERSARIAL_LENGTH / (OPEN_DEFAULT.length + 1));

const longValues = [
  {
    name: "unclosed defaults",
    text: OPEN_DEFAULT.repeat(ADVERSARIAL_LENGTH / OPEN_DEFAULT.length),
  },
  {
    name: "closed nested defaults",
    text: `${OPEN_DEFAULT.repeat(NESTING)}${"}".repeat(NESTING)}`,
  },
  {
    name: "adjacent nested defaults",
    text: `\${A:-\${B:-c}}`.repeat(ADVERSARIAL_LENGTH / 13),
  },
];

test.each(longValues)(
  "isLiteralSecretValue finishes 200,000 characters of $name within 50 ms",
  ({ text }) => {
    expect(
      leastCpuMilliseconds(() => {
        isLiteralSecretValue(text);
      }, TIME_LIMIT_MS)
    ).toBeLessThan(TIME_LIMIT_MS);
  }
);

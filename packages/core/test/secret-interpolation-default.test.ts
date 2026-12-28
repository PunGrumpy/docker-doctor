import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  parseCompose,
} from "../src/parsers/compose-parser";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { readDockerfileValue } from "../src/parsers/variable-value";
import { noPlaintextSecrets } from "../src/rules/compose-security";
import { redactSecrets } from "../src/rules/redact-secrets";
import { isLiteralSecret } from "../src/rules/secret-keywords";
import { noSecretsInEnv } from "../src/rules/security";

const isLiteralSecretValue = (value: string): boolean =>
  isLiteralSecret(readDockerfileValue(value, { escapeCharacter: "\\" }).text);

const checkCompose = (source: string) =>
  noPlaintextSecrets.check(parseCompose(source, "compose.yml"), "compose.yml", {
    locate: createComposeLocator(source),
  });

const composeWithMapValue = (value: string): string => `services:
  db:
    image: postgres:17
    environment:
      POSTGRES_PASSWORD: "${value}"
`;

const composeWithListEntry = (entry: string): string => `services:
  db:
    image: postgres:17
    environment:
      - ${entry}
`;

const checkDockerfile = (instruction: string) =>
  noSecretsInEnv.check(
    parseDockerfile(`FROM alpine:3.21\n${instruction}\n`),
    "Dockerfile"
  );

describe("isLiteralSecretValue with an interpolation default", () => {
  test.each([
    `\${DB_PASSWORD:-hunter2hunter2}`,
    `\${DB_PASSWORD-hunter2hunter2}`,
    `"\${DB_PASSWORD:-hunter2hunter2}"`,
  ])("%s holds a literal", (value) => {
    expect(isLiteralSecretValue(value)).toBe(true);
  });

  test.each([
    `\${DB_PASSWORD}`,
    "$DB_PASSWORD",
    `\${DB_PASSWORD:?must be set}`,
    `\${DB_PASSWORD?must-be-set}`,
    `\${DB_PASSWORD+other-word}`,
    `\${DB_PASSWORD/old-word/new}`,
    `\${DB_PASSWORD:-}`,
    `\${DB_PASSWORD:-$OTHER}`,
    `\${DB_PASSWORD:-\${OTHER}}`,
  ])("%s holds no literal", (value) => {
    expect(isLiteralSecretValue(value)).toBe(false);
  });

  test("a switch word as the default is not a secret", () => {
    expect(isLiteralSecretValue(`\${AUTH_ENABLED:-true}`)).toBe(false);
  });
});

describe("no-plaintext-secrets with an interpolation default", () => {
  test("reports a literal default in the map form", () => {
    expect(
      checkCompose(composeWithMapValue(`\${POSTGRES_PASSWORD:-hunter2hunter2}`))
    ).toHaveLength(1);
  });

  test("reports a literal default in the list form", () => {
    expect(
      checkCompose(
        composeWithListEntry(
          `POSTGRES_PASSWORD=\${POSTGRES_PASSWORD:-hunter2hunter2}`
        )
      )
    ).toHaveLength(1);
  });

  // Behind a variable, the same characters start the rest of an address.
  test.each(["@", "#", "/", "."])(
    "a text that starts with %s is a secret in front of a variable only",
    (start) => {
      const text = `${start}hunter2hunter2`;

      expect(
        checkCompose(composeWithMapValue(`${text}\${SUFFIX}`))
      ).toHaveLength(1);
      expect(
        checkCompose(composeWithMapValue(`\${PREFIX}${text}`))
      ).toHaveLength(0);
    }
  );

  test.each([`\${POSTGRES_PASSWORD}`, `\${POSTGRES_PASSWORD:?set it}`])(
    "accepts %s",
    (value) => {
      expect(checkCompose(composeWithMapValue(value))).toHaveLength(0);
    }
  );
});

describe("no-secrets-in-env with an interpolation default", () => {
  test("reports a literal default", () => {
    expect(
      checkDockerfile(`ENV API_KEY=\${API_KEY:-abcd1234abcd1234}`)
    ).toHaveLength(1);
  });

  test("accepts a plain reference", () => {
    expect(checkDockerfile(`ENV API_KEY=\${API_KEY}`)).toHaveLength(0);
  });

  test.each([`\${STAGE+hunter2hunter2}`, `\${STAGE:+hunter2hunter2}`])(
    "reports the literal in %s, used when the variable is set",
    (value) => {
      expect(
        checkDockerfile(`ENV STAGE=production\nENV DB_PASSWORD=${value}`)
      ).toHaveLength(1);
    }
  );

  test("accepts a command, which no shell runs, with an address behind it", () => {
    expect(
      checkDockerfile("ENV DB_PASSWORD=$(get)@db.example.com")
    ).toHaveLength(0);
  });

  test("accepts a build argument declared empty", () => {
    expect(checkDockerfile('ARG GITHUB_TOKEN=""')).toHaveLength(0);
  });
});

describe("redactSecrets with an interpolation default", () => {
  test("masks the default in a Compose mapping line", () => {
    const masked = redactSecrets(
      `POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:-hunter2hunter2}`
    );

    expect(masked).not.toContain("hunter2hunter2");
  });

  test("masks the default in an ENV assignment", () => {
    const masked = redactSecrets(`ENV API_KEY=\${API_KEY:-abcd1234abcd1234}`);

    expect(masked).not.toContain("abcd1234abcd1234");
  });

  test("leaves a plain reference as written", () => {
    const line = `POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}`;

    expect(redactSecrets(line)).toBe(line);
  });
});

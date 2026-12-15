import { describe, expect, test } from "bun:test";

import { parseCompose } from "../src/parsers/compose-parser";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { noPlaintextSecrets } from "../src/rules/compose-security";
import { redactSecretLines, redactSecrets } from "../src/rules/redact-secrets";
import { noSecretsInEnv } from "../src/rules/security";

// Base64 uses `/`, so a generated key can start with one.
const SLASH_VALUE = "/fake+base64/value==";

describe("redactSecrets on a secret that starts with a slash", () => {
  test.each([
    `AWS_SECRET_ACCESS_KEY=${SLASH_VALUE}`,
    `AWS_SECRET_ACCESS_KEY="${SLASH_VALUE}"`,
    `ENV AWS_SECRET_ACCESS_KEY ${SLASH_VALUE}`,
    `AWS_SECRET_ACCESS_KEY: ${SLASH_VALUE}`,
    `API_KEY=\${API_KEY:-${SLASH_VALUE}}`,
    `tool --password ${SLASH_VALUE}`,
    `npm config set _authToken ${SLASH_VALUE}`,
    `curl -H "X-Api-Key: ${SLASH_VALUE}"`,
    `curl -H "Authorization: Bearer ${SLASH_VALUE}"`,
    `curl -H "Cookie: ${SLASH_VALUE}"`,
  ])("masks the value in %s", (text) => {
    const masked = redactSecrets(text);

    expect(masked).toContain("***");
    expect(masked).not.toContain(SLASH_VALUE);
  });

  test("masks the word after a secret flag that ends a line", () => {
    const [, masked] = redactSecretLines([
      "RUN tool --password \\",
      `  ${SLASH_VALUE}`,
    ]);

    expect(masked).toBe("  ***");
  });

  test("leaves the path under a key that names a file", () => {
    const line = "POSTGRES_PASSWORD_FILE=/run/secrets/db";

    expect(redactSecrets(line)).toBe(line);
  });
});

describe("the secrets rules on a credentials path", () => {
  const entry = "GOOGLE_APPLICATION_CREDENTIALS=/run/secrets/key.json";

  test.each(["ENV", "ARG"])("no-secrets-in-env accepts it in %s", (word) => {
    const instructions = parseDockerfile(
      `FROM alpine:3.21\n${word} ${entry}\n`
    );

    expect(noSecretsInEnv.check(instructions, "Dockerfile")).toEqual([]);
  });

  test("no-plaintext-secrets accepts it", () => {
    const source = `services:\n  app:\n    environment:\n      - ${entry}\n`;

    expect(
      noPlaintextSecrets.check(
        parseCompose(source, "compose.yml"),
        "compose.yml"
      )
    ).toEqual([]);
  });
});

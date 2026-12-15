import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  parseCompose,
} from "../src/parsers/compose-parser";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { noPlaintextSecrets } from "../src/rules/compose-security";
import { redactSecrets } from "../src/rules/redact-secrets";
import { noSecretsInEnv } from "../src/rules/security";

const checkCompose = (source: string) =>
  noPlaintextSecrets.check(parseCompose(source, "compose.yml"), "compose.yml", {
    locate: createComposeLocator(source),
  });

const composeWithMapValue = (value: string): string => `services:
  db:
    image: postgres:17
    environment:
      DB_PASSWORD: "${value}"
`;

const composeWithListEntry = (entry: string): string => `services:
  db:
    image: postgres:17
    environment:
      - ${entry}
`;

// Compose reads `$$` as one literal `$`, so these values name no variable.
describe("no-plaintext-secrets with an escaped dollar", () => {
  test("reports a literal that starts with $$ in the map form", () => {
    const findings = checkCompose(composeWithMapValue("$$FAKEliteral123"));

    expect(findings).toHaveLength(1);
    expect(findings[0]?.line).toBe(5);
  });

  test("reports a literal that starts with $$ in the list form", () => {
    expect(
      checkCompose(composeWithListEntry("DB_PASSWORD=$$FAKEliteral123"))
    ).toHaveLength(1);
  });

  test.each(["$$$DB_PASSWORD", `$$\${DB_PASSWORD}`, "$DB_PASSWORD", "$$"])(
    "accepts %s, which holds no literal past the escaped dollars",
    (value) => {
      expect(checkCompose(composeWithMapValue(value))).toHaveLength(0);
    }
  );
});

describe("no-secrets-in-env with $$", () => {
  test("a Dockerfile gives $$ no meaning, so the value stays a reference", () => {
    const findings = noSecretsInEnv.check(
      parseDockerfile("FROM alpine:3.21\nENV DB_PASSWORD=$$FAKEliteral123\n"),
      "Dockerfile"
    );

    expect(findings).toHaveLength(0);
  });
});

describe("redactSecrets with an escaped dollar", () => {
  test("masks a literal that starts with $$ in a Compose mapping line", () => {
    expect(redactSecrets('DB_PASSWORD: "$$FAKEliteral123"')).not.toContain(
      "FAKEliteral123"
    );
  });

  test("masks a literal that starts with $$ in a Compose list entry", () => {
    expect(redactSecrets("- DB_PASSWORD=$$FAKEliteral123")).not.toContain(
      "FAKEliteral123"
    );
  });
});

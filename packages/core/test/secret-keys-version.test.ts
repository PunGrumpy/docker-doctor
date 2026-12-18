import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { noPlaintextSecrets } from "../src/rules/compose-security";
import { looksSecret, redactSecretLines } from "../src/rules/redact-secrets";
import { isSecretKey } from "../src/rules/secret-keywords";
import { noSecretsInEnv } from "../src/rules/security";

const dockerfileFindings = (line: string): string[] =>
  noSecretsInEnv
    .check(parseDockerfile(`FROM alpine:3.20\n${line}`), "Dockerfile")
    .map((d) => d.message);

const composeFindings = (key: string, value: string): string[] =>
  noPlaintextSecrets
    .check(
      { services: { app: { environment: { [key]: value } } } },
      "compose.yml"
    )
    .map((d) => d.message);

describe("a key with the word version", () => {
  test.each([
    "ARG DOCKER_CREDENTIAL_GCR_VERSION=2.1.22",
    "ARG GIT_CREDENTIAL_MANAGER_VERSION=2.6.0",
    "ARG SECRET_VERSION=latest",
    "ENV TOKEN_VERSION=2",
    // docker build --check does not report this one either.
    "ENV VERSION_SECRET=abc123realvalue",
  ])("%s is not reported", (line) => {
    expect(dockerfileFindings(line)).toEqual([]);
  });

  test("is not reported in Compose", () => {
    expect(composeFindings("TOKEN_VERSION", "2")).toEqual([]);
  });

  test("a secret key without it is still reported", () => {
    expect(dockerfileFindings("ENV API_TOKEN=abc123realvalue")).toEqual<
      unknown[]
    >([expect.stringContaining("API_TOKEN")]);
  });

  test("a provider token under it is still reported", () => {
    expect(
      composeFindings("TOKEN_VERSION", "ghp_FAKE1234567890abcdefFAKE1234")
    ).not.toEqual([]);
  });
});

const FAKE_SECRET = "Zq8vK2mP9xR4tL7wN3bY6hJ1";

describe("a reported key with the word version in camelCase", () => {
  test.each(["versionPassword", "X_versionPassword"])(
    "ENV %s is reported and masked",
    (key) => {
      const line = `ENV ${key}=${FAKE_SECRET}`;

      expect(dockerfileFindings(line)).toEqual<unknown[]>([
        expect.stringContaining(key),
      ]);
      expect(redactSecretLines([line]).join("\n")).not.toContain(FAKE_SECRET);
    }
  );

  test.each(["versionPassword", "X-versionPassword"])(
    "Compose %s is reported and masked",
    (key) => {
      expect(composeFindings(key, FAKE_SECRET)).toEqual<unknown[]>([
        expect.stringContaining(key),
      ]);
      expect(
        redactSecretLines([
          "    environment:",
          `      ${key}: ${FAKE_SECRET}`,
        ]).join("\n")
      ).not.toContain(FAKE_SECRET);
    }
  );

  test.each([
    ["ENV TOKEN_VERSION=2", "TOKEN_VERSION", "2"],
    ["      apiTokenVersion: 3", "apiTokenVersion", "3"],
  ])("%s stays unreported and readable", (line, key, value) => {
    expect(composeFindings(key, value)).toEqual([]);
    expect(redactSecretLines([line])).toEqual([line]);
  });
});

describe("masking covers every key a rule reports", () => {
  const words = ["version", "password", "token", "api", "key", "x", "Public"];
  const separators = ["_", "-", ".", ""];

  const keys = words.flatMap((first) =>
    words.flatMap((second) =>
      separators.flatMap((sep) => [
        `${first}${sep}${second}`,
        `${first}${sep}${second[0].toUpperCase()}${second.slice(1)}`,
        `${first.toUpperCase()}${sep}${second.toUpperCase()}`,
      ])
    )
  );

  test("looksSecret holds for each secret key", () => {
    expect(keys.filter((key) => isSecretKey(key) && !looksSecret(key))).toEqual(
      []
    );
  });
});

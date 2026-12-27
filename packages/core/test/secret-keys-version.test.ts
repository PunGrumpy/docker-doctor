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
    "ENV VERSION_SECRET=not-a-real-value",
  ])("%s is not reported", (line) => {
    expect(dockerfileFindings(line)).toEqual([]);
  });

  test("is not reported in Compose", () => {
    expect(composeFindings("TOKEN_VERSION", "2")).toEqual([]);
  });

  test("a secret key without it is still reported", () => {
    expect(dockerfileFindings("ENV API_TOKEN=not-a-real-value")).toEqual<
      unknown[]
    >([expect.stringContaining("API_TOKEN")]);
  });
});

const FAKE_SECRET = "not-a-real-value";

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
  ])("%s stays unreported, and is masked as on main", (line, key, value) => {
    expect(composeFindings(key, value)).toEqual([]);
    expect(redactSecretLines([line])).toEqual([
      line.replace(new RegExp(`${value}$`, "u"), "***"),
    ]);
  });
});

describe("an unreported key with the word version beside a finding", () => {
  test.each([
    "VERSION_CONTROL_TOKEN",
    "VERSION_TOKEN",
    "SECRET_VERSION_KEY",
    "DB_PASSWORD_VERSION",
    "Version-Password",
  ])("%s is masked in a Dockerfile", (key) => {
    const lines = [
      `ENV ${key}=${FAKE_SECRET}`,
      `ENV GIT_PASSWORD=${FAKE_SECRET}`,
    ];

    expect(dockerfileFindings(lines.join("\n"))).toEqual<unknown[]>([
      expect.stringContaining("GIT_PASSWORD"),
    ]);
    expect(redactSecretLines(lines).join("\n")).not.toContain(FAKE_SECRET);
  });

  test.each([
    "VERSION_CONTROL_TOKEN",
    "VERSION_TOKEN",
    "SECRET_VERSION_KEY",
    "DB_PASSWORD_VERSION",
    "Version-Password",
  ])("%s is masked in Compose", (key) => {
    expect(composeFindings(key, FAKE_SECRET)).toEqual([]);
    expect(
      redactSecretLines([
        "    environment:",
        `      ${key}: ${FAKE_SECRET}`,
        `      GIT_PASSWORD: ${FAKE_SECRET}`,
      ]).join("\n")
    ).not.toContain(FAKE_SECRET);
  });
});

// Main masked a key when its normalised form was a secret key, with no
// version allowance. Swapping the word for a neutral one gives that answer.
const mainMasks = (key: string): boolean =>
  isSecretKey(
    key
      .replaceAll(/(?<=[a-z0-9])(?=[A-Z])/gu, "_")
      .replaceAll("-", "_")
      .replaceAll("VERSION", "X")
      .replaceAll(/version/giu, "x")
  );

describe("masking covers every key a rule reports or main masked", () => {
  const words = [
    "version",
    "password",
    "token",
    "secret",
    "control",
    "api",
    "key",
    "db",
    "x",
    "Public",
  ];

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

  test("looksSecret holds for each key main masked", () => {
    expect(keys.filter((key) => mainMasks(key) && !looksSecret(key))).toEqual(
      []
    );
  });
});

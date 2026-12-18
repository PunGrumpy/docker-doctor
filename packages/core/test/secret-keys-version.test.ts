import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { noPlaintextSecrets } from "../src/rules/compose-security";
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

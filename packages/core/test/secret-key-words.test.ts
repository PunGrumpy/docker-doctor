import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { noPlaintextSecrets } from "../src/rules/compose-security";
import { redactSecrets } from "../src/rules/redact-secrets";
import { noSecretsInEnv } from "../src/rules/security";

const FAKE_VALUE = "FAKEvalue123";

const envFindings = (key: string): string[] =>
  noSecretsInEnv
    .check(
      parseDockerfile(`FROM alpine:3.20\nENV ${key}=${FAKE_VALUE}`),
      "Dockerfile"
    )
    .map((d) => d.message);

const composeFindings = (key: string): string[] =>
  noPlaintextSecrets
    .check(
      { services: { app: { environment: { [key]: FAKE_VALUE } } } },
      "compose.yml"
    )
    .map((d) => d.message);

describe("a key that ends in the word pass", () => {
  test.each(["SMTP_PASS", "DB_PASS"])("%s is reported", (key) => {
    expect(envFindings(key)).toEqual<unknown[]>([expect.stringContaining(key)]);
    expect(composeFindings(key)).toEqual<unknown[]>([
      expect.stringContaining(key),
    ]);
  });

  test.each([
    "BYPASS",
    "COMPASS_URL",
    "PASSENGER_COUNT",
    "PASSIVE_PORTS",
    "PASS_THROUGH",
    "PROXY_PASS_HEADER",
    "PASS",
  ])("%s is not reported", (key) => {
    expect(envFindings(key)).toEqual([]);
    expect(composeFindings(key)).toEqual([]);
  });

  test("its value is masked in a quoted RUN", () => {
    expect(
      redactSecrets(`RUN export DB_PASS=${FAKE_VALUE} && npm install`)
    ).toBe("RUN export DB_PASS=*** && npm install");
  });
});

describe("redactSecrets on npm set", () => {
  test.each(["npm", "pnpm"])("masks the token of %s set", (tool) => {
    expect(
      redactSecrets(
        `RUN ${tool} set //registry.npmjs.org/:_authToken ${FAKE_VALUE} && npm ci`
      )
    ).toBe(`RUN ${tool} set //registry.npmjs.org/:_authToken *** && npm ci`);
  });

  test.each([
    `set -e _authToken ${FAKE_VALUE}`,
    `docker context set _authToken ${FAKE_VALUE}`,
    `npm settings _authToken ${FAKE_VALUE}`,
    "npm set registry https://registry.example.com/",
    "npm set //registry.npmjs.org/:_authToken $NPM_TOKEN",
  ])("leaves %s as written", (line) => {
    expect(redactSecrets(line)).toBe(line);
  });
});

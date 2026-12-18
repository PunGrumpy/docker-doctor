import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { noSecretsInEnv } from "../src/rules/security";

const check = (instruction: string) =>
  noSecretsInEnv.check(
    parseDockerfile(`FROM alpine:3.21\n${instruction}\n`),
    "Dockerfile"
  );

describe("no-secrets-in-env on the legacy ENV KEY value form", () => {
  test.each([
    ["ENV JWT_SECRET c2VjcmV0c2VjcmV0c2VjcmV0=", "JWT_SECRET", "c2VjcmV0"],
    [
      "ENV DATABASE_URL postgres://app:pw@db/app?sslmode=disable",
      "DATABASE_URL",
      "app:pw",
    ],
    ["ENV SESSION_SECRET plainvalue123", "SESSION_SECRET", "plainvalue123"],
  ])("%s reports the key, not the value", (instruction, key, value) => {
    const messages = check(instruction).map((d) => d.message);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(`'${key}'`);
    expect(messages[0]).not.toContain(value);
  });

  test.each(["ENV A=1 B=2", "ENV NODE_ENV production"])(
    "%s reports nothing",
    (instruction) => {
      expect(check(instruction)).toEqual([]);
    }
  );

  test("a quoted value with = keeps the modern form", () => {
    const messages = check('ENV MY_PASSWORD="a b=c"').map((d) => d.message);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("'MY_PASSWORD'");
  });

  test.each([
    ["ENV PGCONNINFO host=db user=app password=Hunter2Hunter2", "password"],
    ["ENV JAVA_OPTS -Dpassword=Hunter2Hunter2 -Xmx512m", "-Dpassword"],
  ])("%s reports the key=value word in the value", (instruction, key) => {
    const messages = check(instruction).map((d) => d.message);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(`'${key}'`);
    expect(messages[0]).not.toContain("Hunter2Hunter2");
  });

  test.each([
    'ENV "A B"=1 JWT_SECRET=abc123realvalue',
    "ENV 'A B'=1 JWT_SECRET=abc123realvalue",
    String.raw`ENV A\ B=1 JWT_SECRET=abc123realvalue`,
  ])("%s keeps the modern form for a quoted first key", (instruction) => {
    const messages = check(instruction).map((d) => d.message);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("'JWT_SECRET'");
  });

  test.each([
    ["ENV #_SECRET=fakeSecret123", ["'#_SECRET'"]],
    ["ENV #_SECRET=x JWT_SECRET=y", ["'#_SECRET'", "'JWT_SECRET'"]],
  ])(
    "%s keeps the modern form for a key that starts with #",
    (instruction, keys) => {
      const messages = check(instruction).map((d) => d.message);

      expect(messages).toHaveLength(keys.length);

      for (const [index, key] of keys.entries()) {
        expect(messages[index]).toContain(key);
      }
    }
  );
});

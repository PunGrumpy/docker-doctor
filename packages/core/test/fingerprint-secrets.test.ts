import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { fingerprintDiagnostics } from "../src/runners/fingerprint";

const FAKE_VALUE = "Fk3v4lu3Zq9Xw7";

// Names and values that the mask of version 0.13.0 does not take for secrets, or judges
// in another way than the rules. A rule may learn more, and the digests below stay.
const NAMES = [
  ["MYSQL_PWD", "POSTGRES_PW", "GPG_PASSPHRASE", "API_KEYS", "API_TOKENS"],
  ["REDIS_PASSWORDS", "DB_PASSWORD2", "Jwt__Key", "APP_KEY", "AUTHTOKEN"],
  ["clientSecret", "openaiApiKey", "app.jwt.secret", "spring.redis.token"],
  ["X-API-KEY", "npm_config_//r.test/:_authToken", "AUTH_HOST", "AUTH_REALM"],
  ["TOKEN_ISSUER", "PASSWORD_HASHER", "DB_SECRET_ARN", "DB_PASSWORD"],
].flat();

const VALUES = [
  FAKE_VALUE,
  `"${FAKE_VALUE} b"`,
  `\${PREFIX}${FAKE_VALUE}`,
  `\${A:-${FAKE_VALUE}}\${B:-}`,
  `\${A:+${FAKE_VALUE}}`,
  `'$${FAKE_VALUE}'`,
  `{${FAKE_VALUE}}`,
  "none",
  "./secrets/gcp.json",
  "<password>",
  `"host=db;password=${FAKE_VALUE}"`,
  `"-----BEGIN PRIVATE KEY-----${FAKE_VALUE}"`,
];

type Spell = (name: string, value: string) => string;

const digestOf = (fingerprint: Spell): string =>
  createHash("sha256")
    .update(
      NAMES.flatMap((name) =>
        VALUES.map((value) => fingerprint(name, value))
      ).join(",")
    )
    .digest("hex")
    .slice(0, 16);

const fingerprintAt = (
  place: { file: string; line: number; rule: string },
  content: string
): string =>
  fingerprintDiagnostics(
    [{ ...place, help: "", message: "", severity: "info" }],
    { [place.file]: content }
  )[0].fingerprint;

const INSTRUCTIONS: [string, Spell][] = [
  ["a3b020b8d55986d5", (name, value) => `ENV ${name}=${value}`],
  ["e8850aceff505d90", (name, value) => `ENV ${name} ${value}`],
  ["7fa5e83c71b5d693", (name, value) => `ARG A=b "${name}"=${value}`],
  ["e1f62d3c642111e6", (name, value) => `RUN export ${name}=${value} && ./run`],
  ["034e45fadfee6fed", (name, value) => `RUN tool --${name} ${value} && ./run`],
  ["177cb238621baa35", (name, value) => `RUN npm config set ${name} ${value}`],
  [
    "ca2ec9180531ba51",
    (name, value) => `RUN curl -H '${name}: ${value}' https://h.test`,
  ],
];

// The digests of this file were taken before the rules learned these names.
test.each(INSTRUCTIONS)(
  "an instruction keeps its fingerprint whatever name it holds, %s",
  (digest, spell) => {
    expect(
      digestOf((name, value) =>
        fingerprintAt(
          { file: "Dockerfile", line: 2, rule: "docker-doctor/avoid-run-cd" },
          `FROM alpine:3.21\n${spell(name, value)}\n`
        )
      )
    ).toBe(digest);
  }
);

const LIST_ITEMS: [string, Spell][] = [
  ["947676dfb2208a6a", (name, value) => JSON.stringify(`${name}=${value}`)],
  [
    "c9eaacd8f29ebee3",
    (name, value) => JSON.stringify({ [name]: value, source: "/a" }),
  ],
];

test.each(LIST_ITEMS)(
  "an item of a Compose list keeps its fingerprint whatever name it holds, %s",
  (digest, spell) => {
    expect(
      digestOf((name, value) =>
        fingerprintAt(
          {
            file: "a.yaml",
            line: 4,
            rule: "docker-doctor/no-broad-bind-mount",
          },
          `services:\n  app:\n    volumes:\n      - ${spell(name, value)}\n`
        )
      )
    ).toBe(digest);
  }
);

const printOf = (name: string, value: string): string =>
  fingerprintAt(
    { file: "Dockerfile", line: 2, rule: "docker-doctor/avoid-run-cd" },
    `FROM alpine:3.21\nENV ${name}=${value}\n`
  );

const listPrintOf = (name: string, value: string): string =>
  fingerprintAt(
    { file: "a.yaml", line: 4, rule: "docker-doctor/no-plaintext-secrets" },
    `services:\n  app:\n    environment:\n      - ${name}=${value}\n`
  );

test.each(["DB_PASSWORD", "SMTP_PASS", "BASIC_AUTH", "PAYMENT_API_KEY"])(
  "a new secret in %s leaves the fingerprint as it was",
  (name) => {
    for (const print of [printOf, listPrintOf]) {
      expect(print(name, `${FAKE_VALUE}b`)).toBe(print(name, FAKE_VALUE));
    }
  }
);

test.each(["TOKEN_EXPIRY", "PASSWORD_LENGTH", "SECRET_PATH", "PORT"])(
  "a new value of %s, which is no secret, changes it",
  (name) => {
    for (const print of [printOf, listPrintOf]) {
      expect(print(name, "60")).not.toBe(print(name, "30"));
    }
  }
);

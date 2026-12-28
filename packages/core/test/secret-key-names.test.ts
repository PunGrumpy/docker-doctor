import { describe, expect, test } from "bun:test";

import { parseCompose } from "../src/parsers/compose-parser";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactComposeLines } from "../src/rules/redact-compose";
import { looksSecret, redactSecretLines } from "../src/rules/redact-secrets";
import { isSecretKey } from "../src/rules/secret-keywords";
import { runComposeRules } from "../src/runners/compose-runner";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import { cpuMilliseconds } from "./cpu-time";

const SECRET = "Hunter2Zq9Xw";

const SECRET_NAMES = [
  ["MYSQL_PWD", "DB_PWD", "SA_PWD", "DB_PW", "POSTGRES_PW"],
  ["REDIS_PASSWORDS", "API_KEYS", "API_TOKENS", "ACCESS_TOKENS"],
  ["DB_PASSWORD2", "API_TOKEN1", "CLIENT_SECRET2", "TOKEN2"],
  ["clientSecret", "apiToken", "dbPassword", "openaiApiKey", "privateKey"],
  ["app.jwt.secret", "spring.redis.token", "spring.datasource.password"],
  ["Jwt__Key", "App__Client__Secret", "Smtp__Password", "X-API-KEY"],
  ["GPG_PASSPHRASE", "SSH_KEY_PASSPHRASE", "PASSPHRASE", "VAULT_SECRET_ID"],
  ["AUTHTOKEN", "ACCESSTOKEN", "CLIENTSECRET", "OPENAIAPIKEY", "APP_KEY"],
  ["npm_config_//registry.test/:_authToken"],
  ["PASSWORD_DB", "MYSQL_PASSWORD_DB", "PASSWORD_DATABASE", "PASSWORD_SERVER"],
  ["SECRET_KEY_DB", "TOKEN_SERVICE", "API_KEY_MANAGER", "AUTH_PASSWORD_DB"],
  ["PASSWORD_BACKEND", "PRIVATE_KEY_PEM", "PRIVATE_KEY_B64", "PAT_DEPLOY"],
].flat();

const OTHER_NAMES = [
  ["PWD", "OLDPWD", "PW", "PWD_LIMIT", "UPWARD", "PASSPHRASES_DIR"],
  ["AUTH_HOST", "AUTH_DOMAIN", "AUTH_REALM", "AUTH_SERVICE_PORT"],
  ["TOKEN_ISSUER", "TOKEN_AUDIENCE", "TOKEN_REFRESH_INTERVAL"],
  ["PASSWORD_HASHER", "PASSWORD_HASH_ALGO", "PASSWORD_HASH_ROUNDS"],
  ["DB_SECRET_ARN", "VAULT_SECRET_ENGINE", "API_KEY_PREFIX", "authHost"],
  ["MAX_TOKENS", "MAX_ACCESS_TOKENS", "maxTokens", "TOKENS", "API_TOKENS_DIR"],
  ["clientSecretFile", "app.jwt.secret.path", "Jwt__Key__Path"],
  ["oAuthClientId", "authButton", "app.auth.mode", "PUBLIC_API_KEYS"],
  ["ACCESS_TOKEN_LIFETIME", "AUTH_CLIENT_ID", "MONGO_AUTH_SOURCE", "AUTH_DB"],
  ["AUTH_SERVER", "AUTH_SERVICE", "AUTH_BACKEND", "AUTH_MANAGER"],
  ["Services__TokenService", "credentials.backend", "secretManager"],
  ["GF_AUTH_ANONYMOUS_ORG_ROLE", "PASSWORD_ENCRYPTION", "SECRET_KEY_REF"],
  ["PUSHER_APP_KEY", "PRIMARY_KEYS", "SESSION_KEY", "HTTP2", "MD5"],
].flat();

const inDockerfile = (name: string): string =>
  `FROM alpine:3.21\nENV ${name}=${SECRET}\n`;

const inList = (name: string): string =>
  `services:\n  web:\n    environment:\n      - ${name}=${SECRET}\n`;

const inMapping = (name: string): string =>
  `services:\n  web:\n    environment:\n      "${name}": ${SECRET}\n`;

const reportsOf = (name: string): number[] => [
  runDockerfileRules(
    parseDockerfile(inDockerfile(name)),
    "Dockerfile",
    []
  ).filter(({ rule }) => rule === "docker-doctor/no-secrets-in-env").length,
  ...[inList(name), inMapping(name)].map(
    (text) =>
      runComposeRules(parseCompose(text, "compose.yml"), "compose.yml").filter(
        ({ rule }) => rule === "docker-doctor/no-plaintext-secrets"
      ).length
  ),
];

const shownOf = (name: string): string =>
  [
    redactSecretLines(inDockerfile(name).split("\n")),
    redactComposeLines(inList(name).split("\n")),
    redactComposeLines(inMapping(name).split("\n")),
  ]
    .flat()
    .join("\n");

describe("the name of a variable", () => {
  test.each(SECRET_NAMES)("%s holds a secret, which is not shown", (name) => {
    expect(reportsOf(name)).toEqual([1, 1, 1]);
    expect(shownOf(name)).not.toContain(SECRET);
  });

  test.each(OTHER_NAMES)("%s holds none", (name) => {
    expect(reportsOf(name)).toEqual([0, 0, 0]);
  });

  // The mask hid these before the rules left them out.
  test.each(["AUTH_HOST", "TOKEN_ISSUER", "DB_SECRET_ARN", "TOKEN_VERSION"])(
    "the value of %s is still not shown",
    (name) => {
      expect(shownOf(name)).not.toContain(SECRET);
    }
  );

  test("each name of two words that is a secret is hidden, in any spelling", () => {
    const words = [
      ["db", "pwd", "pw", "pass", "password", "passwords", "passphrase"],
      ["api", "auth", "token", "tokens", "key", "keys", "secret", "app"],
      ["client", "jwt", "host", "issuer", "version", "public", "max", "x2"],
    ].flat();

    const spellings = [
      (first: string, second: string) => `${first}_${second}`,
      (first: string, second: string) => `${first}__${second}2`,
      (first: string, second: string) => `${first}-${second}`,
      (first: string, second: string) => `${first}.${second}`,
      (first: string, second: string) => `${first}${second}`.toUpperCase(),
      (first: string, second: string) =>
        `${first}${second[0].toUpperCase()}${second.slice(1)}`,
    ];

    const names = words.flatMap((first) =>
      words.flatMap((second) => spellings.map((spell) => spell(first, second)))
    );

    const secrets = names.filter(isSecretKey);

    expect(secrets.length).toBeGreaterThan(300);
    expect(secrets.filter((name) => !looksSecret(name))).toEqual([]);
  });

  test("of 200,000 characters is judged in linear time", () => {
    const milliseconds = cpuMilliseconds(() => {
      for (const unit of ["_", "a_", "aB", "._", "max_", "token", "1"]) {
        isSecretKey(unit.repeat(200_000 / unit.length));
        isSecretKey(`max_${unit.repeat(200_000 / unit.length)}`);
      }
    });

    expect(milliseconds).toBeLessThan(2000);
  });
});

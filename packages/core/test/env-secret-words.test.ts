import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactSecretLines } from "../src/rules/redact-secrets";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const SECRET = "Hunter2Zq9Xw";

const messagesOf = (line: string): string[] =>
  runDockerfileRules(
    parseDockerfile(`FROM alpine:3.21\n${line}\n`),
    "Dockerfile",
    []
  )
    .filter(({ rule }) => rule === "docker-doctor/no-secrets-in-env")
    .map(({ message }) => message);

describe("a word of an ENV or ARG", () => {
  // Each line with the key that BuildKit gives the secret, or the program that
  // reads the value.
  test.each([
    [`ENV "DB_PASSWORD"=${SECRET}`, "DB_PASSWORD"],
    [`ENV 'DB_PASSWORD'=${SECRET}`, "DB_PASSWORD"],
    [`ENV DB_PASS"WORD"=${SECRET}`, "DB_PASSWORD"],
    [`ENV A=b "DB_PASSWORD"="${SECRET}" C=d`, "DB_PASSWORD"],
    [`ENV "DB_PASSWORD" ${SECRET}`, "DB_PASSWORD"],
    [`ARG "DB_PASSWORD"=${SECRET}`, "DB_PASSWORD"],
    [`ONBUILD ENV "DB_PASSWORD"=${SECRET}`, "DB_PASSWORD"],
    [`ENV JAVA_OPTS="-Ddb.password=${SECRET} -Xmx1g"`, "-Ddb.password"],
    [`ENV JAVA_OPTS=-Ddb.password=${SECRET}`, "-Ddb.password"],
    [`ENV JAVA_OPTS="-Ddb.password=none;${SECRET}"`, "-Ddb.password"],
    [`ENV PGCONN="password=${SECRET} host=db"`, "password"],
    [`ENV REDIS_OPTS="--auth=${SECRET}"`, "--auth"],
    [`ENV PGCONN='password=${SECRET} host=db'`, "password"],
    [`ENV PGCONN=" password=${SECRET}"`, "password"],
    [`ENV PGCONN="$BASE password=${SECRET}"`, "password"],
    [`ENV \${P}_PASSWORD=${SECRET}`, `\${P}_PASSWORD`],
    [`ENV FEED="https://$HOST/v1?access_token=${SECRET}"`, "access_token"],
  ])("gives the secret of %s to %s", (line, key) => {
    const messages = messagesOf(line);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(`'${key}'`);
    expect(messages[0]).not.toContain(SECRET);
    expect(redactSecretLines([line])[0]).not.toContain(SECRET);
  });

  test("a secret that holds a pair of its own is one finding", () => {
    const messages = messagesOf(`ENV DB_PASSWORD="host=db password=${SECRET}"`);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("'DB_PASSWORD'");
  });

  test.each([
    'ENV "NODE_ENV"=production',
    'ENV "DB_PASSWORD"="$PW"',
    'ENV JAVA_OPTS="-Ddb.password=$PW -Xmx1g"',
    `ENV JAVA_OPTS="-Ddb.password=\${PW} -Xmx1g"`,
    `ENV JAVA_OPTS='-Ddb.password=\${PW} -Xmx1g'`,
    'ENV PGCONN="host=db user=app"',
    'ENV PGCONN="password= host=db"',
    'ENV OPTS="--password-file=/run/secrets/pg"',
    'ENV H="token=,region=eu"',
    'ENV POSTGRES_INITDB_ARGS="--auth=scram-sha-256"',
    "ENV POSTGRES_INITDB_ARGS='--auth-host=md5 --auth-local=trust'",
    'ENV MYSQLD_OPTS="--default-auth=mysql_native_password"',
    "ENV PROXY_AUTH=basic",
    `ENV ARGS='["--password=$DB_PASSWORD","--user=app"]'`,
  ])("holds no secret in %s", (line) => {
    expect(messagesOf(line)).toEqual([]);
  });
});

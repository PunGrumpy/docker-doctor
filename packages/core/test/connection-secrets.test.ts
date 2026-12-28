import { describe, expect, test } from "bun:test";

import { parseCompose } from "../src/parsers/compose-parser";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { findConnectionSecrets } from "../src/rules/connection-secrets";
import { redactComposeLines } from "../src/rules/redact-compose";
import { redactSecretLines } from "../src/rules/redact-secrets";
import { runComposeRules } from "../src/runners/compose-runner";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import type { Diagnostic } from "../src/types/index";
import { cpuMilliseconds } from "./cpu-time";

const SECRET = "Hunter2Zq9Xw";

const secretFindings = (diagnostics: readonly Diagnostic[]): Diagnostic[] =>
  diagnostics.filter(({ rule }) => rule.includes("secrets"));

const inQuotes = (value: string): string =>
  value.replaceAll('"', String.raw`\"`);

const inYaml = (value: string): string => JSON.stringify(`SETTING=${value}`);

const DOCKERFILE = {
  kind: "Dockerfile",
  report: (text: string) =>
    secretFindings(runDockerfileRules(parseDockerfile(text), "Dockerfile", [])),
  show: (text: string) => redactSecretLines(text.split("\n")).join("\n"),
  write: (value: string) =>
    `FROM alpine:3.21\nENV SETTING="${inQuotes(value)}"\n`,
};

const LEGACY = {
  ...DOCKERFILE,
  kind: "Dockerfile in the legacy form",
  write: (value: string) =>
    `FROM alpine:3.21\nENV SETTING "${inQuotes(value)}"\n`,
};

const COMPOSE = {
  kind: "Compose file",
  report: (text: string) =>
    secretFindings(
      runComposeRules(parseCompose(text, "compose.yml"), "compose.yml")
    ),
  show: (text: string) => redactComposeLines(text.split("\n")).join("\n"),
  write: (value: string) =>
    `services:\n  web:\n    environment:\n      SETTING: ${JSON.stringify(value)}\n`,
};

const LIST = {
  ...COMPOSE,
  kind: "Compose list",
  write: (value: string) =>
    `services:\n  web:\n    environment:\n      - ${inYaml(value)}\n`,
};

const BUILD_ARGUMENTS = {
  ...COMPOSE,
  kind: "list of build arguments",
  write: (value: string) =>
    `services:\n  web:\n    build:\n      context: .\n      args:\n        - ${inYaml(value)}\n`,
};

const KINDS = [DOCKERFILE, LEGACY, COMPOSE, LIST, BUILD_ARGUMENTS];

const HOLDING = [
  `Server=db;Database=app;User Id=sa;Password=${SECRET}`,
  `Server=db;Password=${SECRET};Encrypt=false`,
  `Server=db;Password="${SECRET};a";Encrypt=false`,
  `Server=db;Pwd=a ${SECRET};Encrypt=false`,
  `Uid=sa;Pwd={p;${SECRET}};Encrypt=yes`,
  `Uid=sa;Pwd={p}};${SECRET}};Encrypt=yes`,
  `Uid=sa;Pwd={p}${SECRET};Encrypt=yes`,
  `Uid=sa;Pwd={${SECRET};\${SUFFIX}};Encrypt=yes`,
  `Pwd={a ${SECRET}};Server=db`,
  `Server=db;Password="p"";${SECRET}";Encrypt=false`,
  `Server=db;Password='p'';${SECRET}';Encrypt=false`,
  `Server=db;Password=""";${SECRET}";Encrypt=false`,
  `sh -c "run --cs 'Server=db;Password="p;${SECRET}""`,
  `password=${SECRET};host=db`,
  `Pwd=${SECRET};Server=db`,
  `AccountKey=${SECRET}==;AccountName=app`,
  `DefaultEndpointsProtocol=https;AccountName=app;AccountKey=${SECRET}==`,
  `host=db user=app password=${SECRET} dbname=app`,
  `host=db user=app password='a ${SECRET}' dbname=app`,
  `jdbc:postgresql://db:5432/app?user=app&password=${SECRET}`,
  `jdbc:sqlserver://db:1433;user=sa;password=${SECRET};encrypt=false`,
  `https://hooks.example.test/deploy?token=${SECRET}`,
  `https://hooks.example.test/deploy?a=b&access_token=${SECRET}&c=d`,
  `https://hooks.example.test/deploy?api_key=${SECRET}#top`,
  `app:${SECRET}@tcp(db:3306)/app`,
  `app:a/${SECRET}@unix(/run/db.sock)/app`,
  `app:${SECRET}@/app?parseTime=true`,
  `app:${SECRET}@tcp/app`,
  `app:${SECRET}@(db:3306)/app`,
  `app:${SECRET}@cloudsql(project:region:db)/app`,
  `app:p@/${SECRET}@tcp(db:3306)/app`,
  `app:p@(${SECRET}@/app`,
  `app:p@tcp(${SECRET}@(db:3306)/app`,
  `app:p@/${SECRET}@tcp4(db:3306)/app`,
  `app:p@/${SECRET}@custom/app`,
  `app:p@/${SECRET}@\${ADDRESS}/app`,
  `app:${SECRET}@cloudsql-mysql(project:region:db)/app`,
  `app:${SECRET}@\${NETWORK}(db:3306)/app`,
  `app:${SECRET}@tcp(a:3306)/app_%s,app:${SECRET}@tcp(b:3306)/app_%s`,
  `app:{{pw}}@tcp(a:3306)/app;app:${SECRET}@tcp(b:3306)/app`,
  `app:${SECRET}@tcp(a:3306)/app ro:\${PW}@tcp(b:3306)/app`,
  `app:p@/a,b:${SECRET}@tcp(db:3306)/app`,
  `jdbc:oracle:thin:app/${SECRET}@//db:1521/app`,
  `jdbc:oracle:thin:app/${SECRET}@db:1521:app`,
  `jdbc:oracle:thin:app/p@${SECRET}@//db:1521/app`,
  `jdbc:oracle:thin:app/${SECRET}@/b@db:1521:app`,
  `jdbc:oracle:thin:app/"p@ ${SECRET}"@//db:1521/app`,
  `jdbc:oracle:thin:app/p@ ${SECRET}@//db:1521/app`,
  `jdbc:oracle:thin:app/a ${SECRET}@//db:1521/app`,
  `jdbc:oracle:thin:a/\${PW}@//a/x,jdbc:oracle:thin:a/${SECRET}@//b/x`,
  `{"url":"jdbc:oracle:thin:app/${SECRET}@\${DB_HOST}:1521/app","mail":"ops@example.com"}`,
  `root:@tcp(a:3306)/app_%s,app:${SECRET}@tcp(b:3306)/app_%s`,
  `ro@tcp(a:3306)/app,app:${SECRET}@tcp(b:3306)/app`,
  `app:${SECRET}@tcp(a:3306)/app,app:${SECRET}@\${REPLICA}`,
  `--dsn app:${SECRET}@tcp(db:3306)/app`,
  `app:@/${SECRET}@tcp(db:3306)/app`,
  `app:@tcp(${SECRET}@/app`,
  `app:${SECRET}/@cloudsql-mysql(project:region:db)/app`,
  `Authorization: Bearer ${SECRET}`,
  `{"db":{"user":"app","password":"${SECRET}"}}`,
  `{"db": {"password" : "a b ${SECRET}"}}`,
];

const HOLDING_NONE = [
  "Server=db;Password=;Encrypt=false",
  `Server=db;Password=\${PW};Encrypt=false`,
  "Server=db;Password=<password>;Encrypt=false",
  "User Id={0};Password={1};Encrypt=false",
  "Uid={user};Pwd={password};Encrypt=yes",
  "Uid={{ .User }};Pwd={{ .Password }};Driver={SQL Server}",
  "Uid={ user };Pwd={ password };Encrypt=yes",
  'https://hooks.example.test/deploy?token={"id"}',
  "{user}:{password}@tcp({host})/{db}",
  "[user]:[password]@/db",
  "postgres://{user}:{password}@{host}/{db}",
  "host=db user=app password=$PW dbname=app",
  `jdbc:postgresql://db:5432/app?user=app&password=\${PW}&ssl=true`,
  "mongodb://db/app?authSource=admin&authMechanism=PLAIN",
  "https://api.example.test/oauth/token?grant_type=password",
  "https://hooks.example.test/deploy?token={token}",
  "Usage: curl https://hooks.example.test/deploy?token=TOKEN",
  `app:\${PW}@tcp(db:3306)/app`,
  "app@tcp(db:3306)/app",
  "app@/app",
  `app:\${PW}@/app`,
  "postgresql://app@/app?host=/run/postgresql",
  `postgresql://app:\${PW}@/app?host=/run/postgresql`,
  "@app/web:@app/api",
  "file:./src/**/*.@(ts|tsx)",
  "src:**/*.@(js|ts)",
  "Note: write to us @(support)",
  "src:./packages/@(web|api)/src",
  "src:./packages/@scope(web)/src",
  "glob:**/@types(old)/x",
  "src:src/@/components",
  "components:@/components,utils:@/lib/utils",
  "react:preact/compat,@/lib:./lib",
  "app:src/app,ui:@/ui",
  "see: the guide @/docs",
  "note: write to the guide@/docs",
  '{"baseUrl":".","paths":{"@/*":["./src/*"]}}',
  '{"imports":{"@/":"./src/"}}',
  "map:^@/(.*)$",
  "unix:@/run/app.sock",
  "eslint:recommended,plugin:@typescript-eslint/recommended",
  "jdbc:oracle:thin:@//oracle:1521/XEPDB1",
  "jdbc:oracle:thin:@/XEPDB1",
  "jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(HOST=db)(PORT=1521))(CONNECT_DATA=(SID=x)))",
  `jdbc:oracle:thin:\${DB_USER}/\${PW}@//\${ORACLE_HOST}:1521/XEPDB1`,
  `jdbc:oracle:thin:a/\${PW}@//a/x,jdbc:oracle:thin:a/\${PW}@//b/x`,
  'jdbc:oracle:thin:a/"<password>"@//db:1521/app?mail=ops@example.com',
  '{"url":"jdbc:oracle:thin:app/<password>@//db:1521/app","mail":"ops@example.com"}',
  `app:\${PW}@tcp(\${A}:3306)/app,ro@tcp(b)/app`,
  `app:\${PW}@tcp(\${A}:3306)/app;ro@tcp(b)/app`,
  "root:@tcp(a:3306)/app,root:@tcp(b:3306)/app",
  "root:@tcp(a:3306)/OrdersDb01,ro@tcp(b:3306)/OrdersDb02",
  `app:\${PW}@tcp(a:3306)/OrdersDb01,ro@tcp(b:3306)/OrdersDb02`,
  `app:\${PW}@tcp(\${A}:3306)/OrdersDb01,app:\${PW}@tcp(\${B}:3306)/OrdersDb02`,
  `app:\${PW}@tcp(a:3306,b:3306)/app;ro:\${PW}@tcp(c:3306)/app`,
  `Authorization: Bearer \${TOKEN}`,
  '{"db":{"user":"app","password":""}}',
  `{"db":{"user":"app","password":"\${PW}"}}`,
  '{"type":"object","required":["password"]}',
  '{"time":"%t","token":"-","user":"%u"}',
  '{"password":"Password","token":"Token"}',
  "bframes=3:pass=2;pass=1",
  "sh -c 'password=$(cat /run/pw) ./run'",
  "token=,region=eu",
  "--password-policy=strong --token-ttl=30",
  "password_file=/run/secrets/pg sslmode=require",
];

describe.each(KINDS)("a value in a $kind", ({ report, show, write }) => {
  test.each(HOLDING)("holds a secret in %s", (value) => {
    const text = write(value);
    const findings = report(text);

    expect(findings).toHaveLength(1);
    expect(`${show(text)}${JSON.stringify(findings)}`).not.toContain(SECRET);
  });

  test.each(HOLDING_NONE)("holds no secret in %s", (value) => {
    expect(report(write(value))).toEqual([]);
  });

  test("hides each of several secrets", () => {
    const text = write(
      `Server=db;Password=${SECRET}; password=x7${SECRET} {"token":"${SECRET}"}`
    );

    expect(report(text).length).toBeGreaterThan(0);
    expect(show(text)).not.toContain(SECRET);
  });
});

test.each(["hunter2", '"hunter2"'])(
  "the password %s in front of a variable is no label",
  (password) => {
    const value = `jdbc:oracle:thin:app/${password}@\${HOST}:1521/app?mail=ops@example.com`;

    expect(COMPOSE.report(COMPOSE.write(value))).toHaveLength(1);
    expect(COMPOSE.show(COMPOSE.write(value))).not.toContain("hunter2");
  }
);

// `TOKEN` is the place of a token in a help text.
test("a token in capitals is a secret", () => {
  const token = "QWERTZUIOPAS";
  const text = DOCKERFILE.write(`https://hooks.example.test/?token=${token}`);

  expect(DOCKERFILE.report(text)).toHaveLength(1);
  expect(DOCKERFILE.show(text)).not.toContain(token);
});

test("the name of a file that holds a connection string is no secret", () => {
  expect(
    COMPOSE.report(
      `services:\n  web:\n    environment:\n      DSN_FILE: "db?password=${SECRET}"\n`
    )
  ).toEqual([]);
});

test("a JSON text of 5,000,000 escapes is read to its end", () => {
  const value = String.raw`\a`.repeat(5_000_000);
  const start = '{"password":"'.length;

  expect(findConnectionSecrets("A", `{"password":"${value}"}`)).toEqual([
    { end: start + value.length, start },
  ]);
});

test("200,000 characters of pairs are read in linear time", () => {
  const units = [
    "?password=a",
    ";password=",
    ';password="',
    "&token='",
    '"password":"',
    '"password" ',
    '"password":"\\',
    "authorization: bearer ",
    "a:@tcp(",
    ",a:b@/",
    "@tcp(a)/,",
    "jdbc:oracle:thin:a/",
    "jdbc:oracle:thin:a/@",
    'jdbc:oracle:thin:a/"@',
    ";pwd={",
    ";pwd={{",
    ";pwd={}}",
    ';pwd="";',
    "@/",
    "password",
    '"a\\"',
  ];

  const milliseconds = cpuMilliseconds(() => {
    for (const unit of units) {
      findConnectionSecrets("A", unit.repeat(200_000 / unit.length));
    }
  });

  expect(milliseconds).toBeLessThan(1500);
});

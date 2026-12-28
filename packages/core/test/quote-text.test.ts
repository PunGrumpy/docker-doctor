import { describe, expect, test } from "bun:test";

import { withoutMarks } from "../src/rules/finding-identity";
import {
  isBaseImage,
  quoteArguments as markArguments,
  quoteBehind as markBehind,
  quoteCommand as markCommand,
  quoteDefault as markDefault,
  quotePart as markPart,
  quoteResolved as markResolved,
  quoteUnder,
  showNames,
  showReason,
  showText as markText,
} from "../src/rules/quote-text";
import { leastCpuMilliseconds } from "./cpu-time";

const FAKE_VALUE = ["Fk3v4", "lu3Zq9"].join("");

// What is left of a text in the message of a finding.
const inMessage =
  <Texts extends string[]>(quote: (...texts: Texts) => string) =>
  (...texts: Texts): string =>
    withoutMarks(quote(...texts));

const quoteArguments = inMessage(markArguments);
const quoteBehind = inMessage(markBehind);
const quoteCommand = inMessage(markCommand);
const quotePart = inMessage(markPart);
const quoteDefault = inMessage(markDefault);

interface InBuild {
  masked?: () => string | undefined;
  whole?: string;
}

const quoteResolved = (
  written: string,
  text: string,
  build: InBuild = {}
): string =>
  withoutMarks(
    markResolved(written, {
      masked: build.masked ?? (() => text),
      text,
      whole: build.whole ?? written,
    })
  );

const quoteBaseImage = (written: string, text: string): string =>
  withoutMarks(
    markResolved(written, {
      masked: () => text,
      readsAsName: isBaseImage,
      text,
      whole: written,
    })
  );

const showText = inMessage(markText);

// Nothing but the text around it says that this one is a password.
const PLAIN_VALUE = ["plain", "word"].join("");

// Each `·` is where a password goes, and each `~` is where one of small letters goes.
const fill = (text: string): string =>
  text.replaceAll("·", FAKE_VALUE).replaceAll("~", PLAIN_VALUE);

describe("a text of the file in a message", () => {
  test.each([
    "web",
    "node:22.11.0-slim",
    `node@sha256:${"a1".repeat(32)}`,
    "registry.example/auth/api:latest",
    "@scope/name@1.2.0",
    "git@github.com:me/app.git",
    "https://example.com:8443/a.tar.gz",
    "http://[::1]:80/",
    `\${DB_PASSWORD}`,
    "/run/secrets/db_password",
    "~/.docker/token/",
    "seccomp:unconfined",
    "two words",
    "acme/password-reset:latest",
    "acme/auth:1.2",
    "acme/auth:22-bookworm",
    `acme/auth:\${TAG:-latest}`,
    `\${AUTH_IMAGE:-acme/auth}`,
    `\${TOKEN_SERVICE_IMAGE:-acme/token:latest}`,
    "mytoken:5000/app",
    `\${AUTH_UID:-1000}`,
    "auth:latest",
    "pwd",
  ])("shows %s", (text) => {
    expect(showText(text)).toBe(text);
  });

  test.each([
    ["DB_PASSWORD=·", "DB_PASSWORD=***"],
    ["API_TOKEN=two ·", "API_TOKEN=***"],
    ["https://me:·@h.test/a", "https://***@h.test/a"],
    ["Server=db;Pwd=·;", "Server=db;Pwd=***;"],
    ["API_TOKEN:·", "API_TOKEN:***"],
    ["DB_PASSWORD=two;~", "DB_PASSWORD=***"],
    ["https://h.test/a?page=2 two", "https://h.test/a?*** two"],
    [`\${DB_PASSWORD:-·}`, `\${DB_PASSWORD:***`],
    ["password:latest-rc123456", "password:***"],
    ["password:12.345.678", "password:***"],
    ["password:12.34", "password:***"],
    ["password:latest as ~", "password:***"],
    ["acme/password:12.345.678", "acme/password:***"],
    ["acme/auth:22-~", "acme/auth:***"],
    ["acme/auth:1-rc12-rc34-rc56", "acme/auth:***"],
    [`\${PASSWORD_UID:-~}`, `\${PASSWORD_UID:***`],
    [`\${API_TOKEN_IMAGE:-~}`, `\${API_TOKEN_IMAGE:***`],
    [`\${API_TOKEN_REGISTRY:-~.txt}`, `\${API_TOKEN_REGISTRY:***`],
    [`\${API_TOKEN_REGISTRY:-~}/a`, `\${API_TOKEN_REGISTRY:***`],
    ["pass\u200Bword ·", "pass\u200Bword ***"],
    ["postgres://$USER:$PASSWORD@db:5432/app", "postgres://***@db:5432/app"],
  ])("hides the password alone in %s", (text, shown) => {
    expect(showText(fill(text))).toBe(shown);
  });

  test.each([
    "DB_PASSWORD ·",
    "DB_PASSWORD=·://",
    "PRIVATE_KEY=a://·",
    "the token is ·",
    "requirepass ·",
    "x-·Ab12Cd34Ef56",
    "https://two ·@h.test/a",
    "https://·?two@h.test/a",
    "me:·@h.test",
    "a://me:·/x",
    "ALTER USER a IDENTIFIED BY '·'",
    `$${FAKE_VALUE}Password ·`,
    "x\u200Bpassword ·",
    // The name shows only when the hidden character parts the words.
    "x\u200Btoken ~",
    // And only when it does not.
    "the to\u200Bken is ~",
    "DB_PASSWORD=two, ~",
    "DB_PASSWORD=$~",
    `DB_PASSWORD=\${~}`,
    "Pwd= ~",
    "***~",
    // It holds a word of a name, and a password can too.
    "Acme2024PostgresServer",
    "https://two ~@h.test",
    "pwd ~",
    "/PWD ~",
    "/pass ~",
    "jwtsecret=~",
    "jwtsecret:~",
    "https://h.test/?sig=two'~",
    // What looks like the mark behind a hidden text.
    "a\uFFFF1\uFFFF",
  ])("is hidden as a whole when it is %s", (text) => {
    expect(showText(fill(text))).toBe("***");
  });
});

describe("a part of a text in a message", () => {
  test("shows no more than the text shows of it", () => {
    const words = fill("--platform=DB_PASSWORD=two ·");

    expect(quotePart(FAKE_VALUE, words)).toBe("'***'");
    expect(quotePart("node", "node AS build")).toBe("'node'");
    expect(quotePart('"node"', '"node" AS build', "node")).toBe("'node'");
  });

  test("is hidden behind a text that holds a secret", () => {
    expect(quoteBehind("/DB_PASSWORD=two", FAKE_VALUE)).toBe("'***'");
    expect(quoteBehind("/DB_PASSWORD=two", `/${PLAIN_VALUE}`)).toBe("'***'");
    expect(quoteBehind("/API_TOKEN=", `//${FAKE_VALUE}`)).toBe("'***'");
    expect(quoteBehind("/API_TOKEN=", `/${FAKE_VALUE}`)).toBe("'***'");
    expect(quoteBehind("/API_TOKEN", FAKE_VALUE)).toBe("'***'");
    expect(quoteBehind("/run/db_password", "/a")).toBe("'/a'");
    expect(quoteBehind("/etc", "//a")).toBe("'//a'");
  });

  test("is hidden when a variable with a secret name gave it", () => {
    expect(quoteResolved("$DB_PASSWORD", FAKE_VALUE)).toBe("'***'");
    expect(quoteDefault(fill(`\${A_TOKEN:-·}`), FAKE_VALUE)).toBe("'***'");
    expect(quoteResolved("node:$TAG", "node:22")).toBe("'node:22'");
  });

  test("is hidden when the text names a secret and does not say it", () => {
    expect(quoteResolved(`\${U:?auth}`, `0:${PLAIN_VALUE}`)).toBe("'***'");
    expect(quoteResolved("auth/$U", `auth/${PLAIN_VALUE}`)).toBe("'***'");
    expect(quoteResolved("$AUTH_IMAGE", `0:${PLAIN_VALUE}`)).toBe("'***'");
  });

  test("shows when the text says it too", () => {
    expect(quoteDefault("/home/me/token", "/home/me/token")).toBe(
      "'/home/me/token'"
    );
    expect(quoteDefault("$HOME/.aws/credentials", "~/.aws/credentials")).toBe(
      "'~/.aws/credentials'"
    );
    expect(quoteDefault(`\${AUTH_UID:-0}`, "0")).toBe("'0'");
    expect(quotePart("acme/auth:latest", "acme/auth:latest AS build")).toBe(
      "'***'"
    );
  });

  test("is hidden when the masked build has another text there or none", () => {
    const text = `a/${PLAIN_VALUE}`;

    expect(quoteResolved("$A", text, { masked: () => "a/***" })).toBe("'***'");
    expect(
      quoteResolved("$A", text, {
        masked: () => {
          [].at(0);
        },
      })
    ).toBe("'***'");
    expect(quoteResolved("$A", text, { masked: () => text })).toBe(`'${text}'`);
  });

  test("is hidden when a variable stands in a secret", () => {
    expect(quoteResolved("https://two$A@h.test", PLAIN_VALUE)).toBe("'***'");
    expect(
      quoteResolved("$A", PLAIN_VALUE, { whole: "--platform=Pwd=two $A" })
    ).toBe("'***'");
    expect(quoteResolved("$A", "node", { whole: "--platform=arm64 $A" })).toBe(
      "'node'"
    );
  });
});

describe("a base image that a variable gives", () => {
  test.each([
    ["$AUTH_IMAGE", "acme/auth:latest"],
    ["$AUTH_IMAGE", "ghcr.io/acme/token-service:latest"],
    ["acme/auth:$AUTH_TAG", "acme/auth:latest"],
    ["ghcr.io/$ORG/auth:latest", "ghcr.io/acme/auth:latest"],
    [`\${AUTH_IMAGE:-acme/auth}`, "acme/auth"],
  ])("shows when %s is %s", (written, image) => {
    expect(quoteBaseImage(written, image)).toBe(`'${image}'`);
  });

  test.each([
    ["$API_TOKEN_IMAGE", PLAIN_VALUE],
    ["$API_TOKEN_IMAGE", `node:${PLAIN_VALUE}`],
    ["$DB_PASSWORD", "acme/web"],
    ["acme/auth/$X", `acme/auth/${PLAIN_VALUE}`],
    ["acme/auth-$X", `acme/auth-${PLAIN_VALUE}`],
    ["acme/auth:$TAG", `acme/auth:22-${PLAIN_VALUE}`],
  ])("is hidden when %s is %s", (written, image) => {
    expect(quoteBaseImage(written, image)).toBe("'***'");
  });
});

const quoteImage = (name: string, image: string, isSetting = true): string =>
  withoutMarks(
    quoteUnder(name, image, `'${image}'`, { takesBareName: !isSetting })
  );

describe("an image under a name", () => {
  test.each([
    ["DB_PASSWORD", PLAIN_VALUE],
    ["DB_PASSWORD", FAKE_VALUE],
    ["pwd", PLAIN_VALUE],
    ["API_TOKEN_IMAGE", PLAIN_VALUE],
    ["auth", `two${FAKE_VALUE}/two`],
    ["auth", `two:${PLAIN_VALUE}`],
  ])("is hidden when %s has the value %s", (name, image) => {
    expect(quoteImage(name, image)).toBe("'***'");
  });

  test.each([
    ["web", "nginx"],
    ["auth", "acme/auth"],
    ["auth", "auth:latest"],
    ["auth", "ghcr.io/Acme/auth:latest"],
    ["auth", "localhost:5000/auth"],
  ])("shows when %s has the value %s", (name, image) => {
    expect(quoteImage(name, image)).toBe(`'${image}'`);
  });

  test("can be one word where only an image goes", () => {
    expect(quoteImage("auth", "nginx", false)).toBe("'nginx'");
    expect(quoteImage("auth", FAKE_VALUE, false)).toBe("'***'");
  });
});

describe("the arguments of an ADD in a message", () => {
  test.each([
    "token.json /etc/",
    "./api_token.sh /usr/bin/",
    "auth.conf auth2.conf /etc/",
    "--chown=app:app auth /auth",
    "secrets/ /run/secrets/",
  ])("show %s", (text) => {
    expect(quoteArguments(text)).toBe(`'${text}'`);
  });

  test.each([
    "DB_PASSWORD ~ /a",
    "DB_PASSWORD · /a",
    "x /DB_PASSWORD=two ~",
    "Acme2024PostgresServer /a",
  ])("are hidden when they are %s", (text) => {
    expect(quoteArguments(fill(text))).toBe("'***'");
  });
});

describe("a command in a message", () => {
  test.each([
    ["curl -u me:· https://h.test", "curl -u *** https://h.test"],
    ["echo root:· | chpasswd", "echo root:*** | chpasswd"],
    [
      "curl https:/\u0000/h.test/?x-amz-signature=·",
      "curl https:/\u0000/h.test/?***",
    ],
    ["login --password-stdin && npm ci", "login --password-stdin && npm ci"],
    ["API_TOKEN=· npm ci", "API_TOKEN=*** npm ci"],
    ["pwd && npm ci", "pwd && npm ci"],
    [
      "--mount=type=secret,id=npm_token,target=/run/token npm ci",
      "--mount=type=secret,id=npm_token,target=/run/token npm ci",
    ],
    ["API_TOKEN=$TOKEN npm ci", "API_TOKEN=$TOKEN npm ci"],
    [
      "echo $TOKEN | docker login --password-stdin",
      "echo $TOKEN | docker login --password-stdin",
    ],
    ["sh -c 'API_TOKEN=· npm ci'", "sh -c 'API_TOKEN=*** npm ci'"],
    ["npm ci --x 'API_TOKEN=·'", "npm ci --x 'API_TOKEN=***"],
    [
      String.raw`sh -c "npm ci --x \"API_TOKEN=·\""`,
      String.raw`sh -c "npm ci --x \"API_TOKEN=***`,
    ],
    [
      String.raw`sh -c "npm ci --x \"API_TOKEN=$TOKEN\""`,
      String.raw`sh -c "npm ci --x \"API_TOKEN=$TOKEN\""`,
    ],
  ])("keeps what is no password in %s", (command, shown) => {
    expect(quoteCommand(fill(command))).toBe(`'${shown}'`);
  });

  test.each([
    "echo · | docker login -u me --password-stdin",
    "printf '%s' '·' | passwd --stdin root",
    `chpasswd <<< "root:·"`,
    `echo root:"$A"'·' | chpasswd`,
    "useradd -p · me",
    "--mount=type=secret,id=npm_token echo requirepass · >> redis.conf",
    "--mount=type=bind,from=API_TOKEN:~,target=/a npm ci",
    "echo pwd ~ >> .env && npm ci",
    "echo requirepass · >> redis.conf",
    "printf 'DB_PASSWORD=%s' · > .env",
    "DB_PASSWORD='$~' npm ci",
    "npm ci --x 'DB_PASSWORD=two ~'",
    "npm ci --x 'API_TOKEN=·' 'DB_PASSWORD=two ~'",
    "npm ci --x 'DSN=Server=db;Pwd=two;~'",
    `sh -c "npm ci --x 'DB_PASSWORD=two ~'"`,
    String.raw`sh -c "npm ci --x \"DB_PASSWORD=two ~\""`,
    `sh -c 'npm ci --x "DB_PASSWORD=two ~"'`,
  ])("is hidden as a whole when it is %s", (command) => {
    expect(quoteCommand(fill(command))).toBe("'***'");
  });
});

describe("an ignore comment in the report", () => {
  test.each([
    ["the port is internal", "the port is internal"],
    ["API_TOKEN: two ·", "API_TOKEN: ***"],
    ["the token is ·", "***"],
    ["needs DB_PASSWORD ·", "***"],
    ["app --password ab ·", "***"],
    ["API_TOKEN=two ~", "***"],
    ["API_TOKEN=two;~", "***"],
    ["API_TOKEN=$~", "***"],
    ["API_TOKEN=$TOKEN", "API_TOKEN=$TOKEN"],
    ["https://h.test/a?token=two ~", "***"],
  ])("has the reason %s", (reason, shown) => {
    expect(showReason(fill(reason))).toBe(shown);
  });

  test.each([
    ["no-such-rule, x", "no-such-rule, x"],
    ["--password,·", "--password,***"],
    ["DB_PASSWORD ·", "***"],
    ["DB_PASSWORD=two, ~", "***"],
    ["API_TOKEN=  ~", "API_TOKEN=  ***"],
  ])("has the names %s", (names, shown) => {
    expect(showNames(fill(names))).toBe(shown);
  });
});

const LENGTH = 200_000;

const LONG_NAMES = Array.from(
  { length: 2000 },
  (_, index) => `${"a b".repeat(33)}${index}`
);

describe("a long text is judged in linear time", () => {
  test.each([
    "a",
    "a ",
    "@",
    "a:b@c ",
    "://",
    "://a?",
    "://a?@",
    "a://b:",
    "password ",
    "password=",
    "password: a, ",
    "echo a|",
    "echo a -stdin ",
    "echo a:b chpasswd ",
    "pwd a ",
    "auth:latest ",
    "token.json /a ",
    "<<< a:",
    "useradd ",
    "identified ",
    "$",
    `\${A`,
    "*** ",
    "\u200B",
    "a\u200B",
    '"',
    "'a' ",
  ])("of %j", (unit) => {
    const text = unit.repeat(LENGTH / unit.length);

    const milliseconds = leastCpuMilliseconds(() => {
      showText(text);
      showReason(text);
      showNames(text);
      quoteCommand(text);
    }, 3000);

    expect(milliseconds).toBeLessThan(3000);
  });

  test.each([
    "a ",
    "a:b@c ",
    "password: a, ",
    "pwd a ",
    "auth:latest ",
    "--mount=id=a ",
    "token.json /a ",
  ])("of the instruction %j", (unit) => {
    const text = unit.repeat(LENGTH / unit.length);

    const milliseconds = leastCpuMilliseconds(() => {
      quoteCommand(text);
      quoteArguments(text);
    }, 3000);

    expect(milliseconds).toBeLessThan(3000);
  });

  test.each<[string, () => void]>([
    [
      "a mount of signs only",
      () => {
        quoteBehind("/".repeat(LENGTH), "/".repeat(LENGTH + 1));
      },
    ],
    [
      "a name that many messages quote",
      () => {
        for (let index = 0; index < 60; index += 1) {
          showText("a ".repeat(LENGTH));
        }
      },
    ],
    [
      "many names that many messages quote",
      () => {
        for (let index = 0; index < 30; index += 1) {
          for (const name of LONG_NAMES) {
            quotePart(name, name);
            showText(name);
          }
        }
      },
    ],
  ])("of %s", (_name, quote) => {
    const milliseconds = leastCpuMilliseconds(quote, 3000);

    expect(milliseconds).toBeLessThan(3000);
  });
});

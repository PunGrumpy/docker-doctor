import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  parseDockerfile,
  parseDockerfileDirectives,
  readComposeFile,
  runComposeFiles,
  runDockerfileRules,
} from "../src/index";
import type { Diagnostic } from "../src/index";

const COMPOSE = "compose.yaml";
const DOCKERFILE = "Dockerfile";

// Only the name in front of it says that this one is a password.
const VALUE = ["plain", "value"].join("");
const VAR = "$";

const scanDockerfile = (content: string): Diagnostic[] =>
  runDockerfileRules(
    parseDockerfile(content),
    DOCKERFILE,
    [DOCKERFILE],
    undefined,
    undefined,
    parseDockerfileDirectives(content)
  );

const scanBuild = (args: string, content: string): Diagnostic[] => {
  const yaml = `services:\n  web:\n    build:\n      context: .\n      args: ${args}\n`;

  const files = runComposeFiles(
    [
      {
        compose: readComposeFile(yaml, COMPOSE),
        file: COMPOSE,
        locate: createComposeLocator(yaml),
      },
    ],
    {
      dockerfiles: new Map([
        [DOCKERFILE, { instructions: parseDockerfile(content) }],
      ]),
    }
  );

  return [...files.values()].flat();
};

const messageOf = (diagnostics: readonly Diagnostic[]): string =>
  diagnostics.map(({ message }) => message).join("\n");

const withValue = (text: string): string => text.replaceAll("~", () => VALUE);

// Each `~` is where the value goes, and the line that uses it names no secret.
const DOCKERFILES: readonly (readonly [route: string, content: string])[] = [
  [
    "ADD",
    "FROM a:1\nARG DB_PASSWORD=~\nENV SRC=https://h.test/$DB_PASSWORD\nADD $SRC /a\nUSER 1",
  ],
  [
    "the second source of an ADD",
    "FROM a:1\nARG DB_PASSWORD=~\nADD x $DB_PASSWORD /a/\nENV SRC=https://h.test/$DB_PASSWORD\nADD x $SRC /a/\nUSER 1",
  ],
  ["FROM", "ARG DB_PASSWORD=~\nARG BASE=acme/$DB_PASSWORD\nFROM $BASE\nUSER 1"],
  [
    "FROM with a tag",
    "ARG DB_PASSWORD=~\nARG BASE=node:$DB_PASSWORD\nFROM $BASE\nUSER 1",
  ],
  ["USER", "FROM a:1\nENV DB_PASSWORD ~\nARG U=0:$DB_PASSWORD\nUSER $U"],
  [
    "a base image that COPY --from reads",
    "ARG DB_PASSWORD=~\nARG BASE=acme/$DB_PASSWORD\nFROM $BASE AS b\nFROM a:1\nCOPY --from=b /a /a\nUSER 1",
  ],
  [
    "ONBUILD ENV",
    "FROM a AS b\nONBUILD ENV A=b API_TOKEN=~ C=d\nFROM b\nENV U=0:$API_TOKEN\nUSER $U",
  ],
  [
    "ONBUILD ARG",
    "FROM a AS b\nONBUILD ARG API_TOKEN=~\nFROM b\nARG U=0:$API_TOKEN\nUSER $U",
  ],
  [
    "ONBUILD ADD",
    "FROM a AS b\nONBUILD ARG API_TOKEN=~\nONBUILD ARG SRC=https://h.test/$API_TOKEN\nFROM b\nADD $SRC /a\nUSER 1",
  ],
  [
    "a stage reached through a variable",
    `ARG I=B\nFROM a AS b\nENV API_TOKEN=~\nFROM ${VAR}{I}\nENV U=0:$API_TOKEN\nUSER $U`,
  ],
  [
    "a default",
    `ARG BASE=acme/${VAR}{DB_PASSWORD:-~}\nFROM ${VAR}{BASE:-a}\nUSER 1`,
  ],
  [
    "a default without a colon",
    `FROM a:1\nARG U=0:${VAR}{DB_PASSWORD-~}\nUSER $U`,
  ],
  [
    "the second secret of one line",
    "FROM a:1\nENV API_TOKEN=x DB_PASSWORD=~\nARG U=0:$DB_PASSWORD\nUSER $U",
  ],
  [
    "a required variable",
    `FROM a:1\nARG DB_PASSWORD=~\nARG U=0:${VAR}{DB_PASSWORD:?no}\nUSER ${VAR}{U:?no}`,
  ],
  [
    "an alternative",
    `FROM a:1\nARG DB_PASSWORD=~\nARG U=${VAR}{DB_PASSWORD:+0:$DB_PASSWORD}\nUSER ${VAR}{U:+$U}`,
  ],
  [
    "nested defaults",
    `FROM a:1\nARG U=0:${VAR}{A:-${VAR}{DB_PASSWORD:-~}}\nUSER ${VAR}{B:-${VAR}{U}}`,
  ],
  [
    "a connection string that lost its names",
    `FROM a:1\nENV DSN="host=db password=~"\nUSER 0:${VAR}{DSN#*d=}`,
  ],
  [
    "an option that lost its name",
    `FROM a:1\nENV OPTS="-x --signing-key=~"\nUSER 0:${VAR}{OPTS#*y=}`,
  ],
  [
    "a connection string with the names of its driver",
    `FROM a:1\nENV DSN="host=db;Pwd=~"\nUSER 0:${VAR}{DSN#*d=}`,
  ],
  [
    "a name that a variable gives",
    "FROM a:1\nARG KEY=API_TOKEN\nENV $KEY=~\nARG U=0:$API_TOKEN\nUSER $U",
  ],
  [
    "a URL that no rule takes for a secret",
    "FROM a:1\nENV API_TOKEN=https://h.test/~\nARG SRC=$API_TOKEN\nADD $SRC /a\nUSER 1",
  ],
  [
    "a user of a stage that the masked build does not find",
    "ARG DB_PASSWORD=b\nARG I=$DB_PASSWORD\nFROM a AS b\nENV U=0:~\nFROM $I\nUSER $U",
  ],
  [
    "a download of a stage that the masked build does not find",
    "ARG DB_PASSWORD=b\nARG I=$DB_PASSWORD\nFROM a AS b\nENV SRC=https://h.test/~\nFROM $I\nADD $SRC /a\nUSER 1",
  ],
  [
    "a text that is too long with the masks in it",
    `ARG API_TOKEN=7\nARG BASE=acme/${"$API_TOKEN".repeat(400)}\nFROM $BASE\nUSER 1`,
  ],
];

const BUILDS: readonly (readonly [
  route: string,
  args: string,
  dockerfile: string,
])[] = [
  [
    "a map, to FROM",
    `{BASE: "acme/${VAR}{DB_PASSWORD:-~}"}`,
    "ARG BASE\nFROM $BASE\nUSER 1",
  ],
  [
    "a map, to USER",
    `{U: "0:${VAR}{DB_PASSWORD:-~}"}`,
    "FROM a:1\nARG U\nUSER $U",
  ],
  [
    "a list, to ADD",
    `["SRC=https://h.test/${VAR}{DB_PASSWORD-~}"]`,
    "FROM a:1\nARG SRC\nADD $SRC /a\nUSER 1",
  ],
  [
    "nested defaults, to USER",
    `["U=0:${VAR}{A:-${VAR}{DB_PASSWORD:-~}}"]`,
    "FROM a:1\nARG U\nUSER $U",
  ],
];

const HIDDEN_RE = /resolves to '\*{3}'/u;

describe("a message hides a secret that comes through variables", () => {
  test.each(DOCKERFILES)("%s", (_route, content) => {
    const message = messageOf(scanDockerfile(withValue(content)));

    expect(message).toMatch(HIDDEN_RE);
    expect(message).not.toContain(VALUE);
  });

  test.each(BUILDS)("build.args as %s", (_route, args, dockerfile) => {
    const message = messageOf(scanBuild(withValue(args), dockerfile));

    expect(message).toMatch(HIDDEN_RE);
    expect(message).not.toContain(VALUE);
  });

  test("COPY --from, where BuildKit fills in no variable", () => {
    const message = messageOf(
      scanDockerfile(
        `FROM a:1\nARG DB_PASSWORD=${VALUE}\nARG BASE=acme/$DB_PASSWORD:latest\nCOPY --from=$BASE /a /a\nUSER 1`
      )
    );

    expect(message).not.toContain("COPY takes files");
    expect(message).not.toContain(VALUE);
  });

  test("also when it is no secret", () => {
    const message = messageOf(
      scanDockerfile("FROM a:1\nARG TOKEN_UID=0\nARG U=$TOKEN_UID\nUSER $U")
    );

    expect(message).toContain("'USER $U' resolves to '***' by default");
  });
});

describe("a message still shows", () => {
  test.each([
    [
      "a base image and a user",
      "ARG API_TOKEN=\nARG TAG=22\nARG BASE=node:$TAG\nFROM $BASE\nARG UID=0\nARG U=$UID\nUSER $U",
      ["'$BASE' resolves to 'node:22'", "'USER $U' resolves to '0'"],
    ],
    [
      "a user beside an empty secret",
      "FROM a:1\nARG API_TOKEN=\nARG U=0$API_TOKEN\nUSER $U",
      ["'USER $U' resolves to '0'"],
    ],
    [
      "a user on both sides of a secret",
      "FROM a:1\nENV A=0 API_TOKEN=~ B=1\nUSER $A:$B",
      ["resolves to '0:1'"],
    ],
    [
      "a user on both sides of a secret in a trigger",
      "FROM a AS b\nONBUILD ENV A=0 $K=~ B=1\nFROM b\nUSER $A:$B",
      ["resolves to '0:1'"],
    ],
    [
      "each download beside one with a secret",
      "FROM a:1\nARG API_TOKEN=~\nARG HOST=https://h.test\nADD $HOST/$API_TOKEN /a\nADD x $HOST/b /c/\nUSER 1",
      ["'$HOST/$API_TOKEN', which resolves to '***'", "to 'https://h.test/b'"],
    ],
  ])("%s", (_text, content, shown) => {
    const message = messageOf(scanDockerfile(withValue(content)));

    for (const text of shown) {
      expect(message).toContain(text);
    }
  });

  test("an argument of a build without a secret in it", () => {
    const message = messageOf(
      scanBuild(
        `{U: "${VAR}{NAME:-0}${VAR}{DB_PASSWORD:-}"}`,
        "FROM a:1\nARG U\nUSER $U"
      )
    );

    expect(message).toContain("'USER $U' resolves to '0' in the build of");
  });
});

// A caller can keep the array and change it between two scans.
describe("a scan reads the instructions as they are now", () => {
  const before = "FROM a:1\nARG OTHER=1\nARG U=0:$DB_PASSWORD\nUSER $U\n";
  const after = before.replace("ARG OTHER=1", `ENV DB_PASSWORD=${VALUE}`);

  const { 1: secret } = parseDockerfile(after);

  test("after an instruction is replaced", () => {
    const instructions = parseDockerfile(before);

    runDockerfileRules(instructions, DOCKERFILE, []);
    instructions[1] = secret;

    const scanned = runDockerfileRules(instructions, DOCKERFILE, []);

    expect(scanned).toEqual(
      runDockerfileRules(parseDockerfile(after), DOCKERFILE, [])
    );
    expect(messageOf(scanned)).toContain("'USER $U' resolves to '***'");
  });

  test("after a field of an instruction is set", () => {
    const instructions = parseDockerfile(before);

    runDockerfileRules(instructions, DOCKERFILE, []);
    Object.assign(instructions[1], secret);

    expect(runDockerfileRules(instructions, DOCKERFILE, [])).toEqual(
      runDockerfileRules(parseDockerfile(after), DOCKERFILE, [])
    );
  });
});

import { describe, expect, test } from "bun:test";

import { parseDockerfileDirectives } from "../src/parsers/dockerfile-directives";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { resolveStages } from "../src/parsers/stage-words";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import { leastCpuMilliseconds } from "./cpu-time";

const check = (content: string) =>
  runDockerfileRules(
    parseDockerfile(content),
    "Dockerfile",
    [],
    undefined,
    undefined,
    parseDockerfileDirectives(content)
  ).filter(({ rule }) => rule === "docker-doctor/no-root-user");

const isReported = (content: string): boolean => check(content).length > 0;

const ROOT_USERS = ["root", "0", "00", "+0", "-0", "0000000000", "ROOT"];
const OTHER_USERS = ["node", "1000", "0100", "10", "app0", "rootless"];

// Ways to write one user, each with the lines it needs above it.
const SPELLINGS: [name: string, write: (user: string) => string][] = [
  ["as it is", (user) => `USER ${user}`],
  ["with a group", (user) => `USER ${user}:app`],
  ["in double quotes", (user) => `USER "${user}"`],
  ["in single quotes with a group", (user) => `USER '${user}:0'`],
  ["quoted in part", (user) => `USER ${user[0]}"${user.slice(1)}"`],
  ["with an escaped letter", (user) => `USER \\${user}`],
  ["in an ARG", (user) => `ARG U=${user}\nUSER $U`],
  ["in a quoted ARG", (user) => `ARG U="${user}"\nUSER \${U}:app`],
  ["in the second ARG of a line", (user) => `ARG G=1 U=${user}\nUSER $U:$G`],
  ["in a chain of ARGs", (user) => `ARG A=${user}\nARG B=$A\nUSER $B`],
  ["in the last of two ARGs", (user) => `ARG U=x\nARG U=${user}\nUSER $U`],
  ["in an ENV", (user) => `ENV U=${user}\nUSER $U`],
  ["in an ENV without an equals sign", (user) => `ENV U ${user}\nUSER $U`],
  ["in an ENV over an ARG", (user) => `ARG U=x\nENV U=${user}\nUSER $U`],
  ["in a fallback", (user) => `USER \${U:-${user}}`],
  ["in a fallback of an ARG", (user) => `ARG U\nUSER \${U-${user}}`],
  ["in a nested fallback", (user) => `USER \${U:-\${V:-${user}}}`],
  ["behind a plus", (user) => `ARG D=1\nUSER \${D:+${user}}`],
  ["behind a prefix", (user) => `ARG U=x-${user}\nUSER \${U#x-}`],
  ["before a suffix", (user) => `ARG U=${user}-x\nUSER \${U%-*}`],
  ["in a replacement", (user) => `ARG U=x\nUSER \${U/x/${user}}`],
  ["glued to an empty variable", (user) => `ARG X=\nUSER ${user}\${X}`],
];

const inOneStage = (user: string) => `FROM node:22\n${user}\n`;

// Ways to bring the variables and the user into the final stage.
const STAGES: [name: string, build: (user: string) => string][] = [
  ["in one stage", inOneStage],
  ["from a parent stage", (user) => `FROM a AS b\n${user}\nFROM b\nRUN x\n`],
  [
    "with variables from a parent stage",
    (user) => {
      const lines = user.split("\n");

      return `FROM a AS b\n${lines.slice(0, -1).join("\n")}\nFROM b AS c\nFROM c\n${lines.at(-1)}\n`;
    },
  ],
];

describe.each(STAGES)("no-root-user %s", (_place, build) => {
  describe.each(SPELLINGS)("with a user %s", (_name, write) => {
    test("reports root, however it is written", () => {
      const missed = ROOT_USERS.filter(
        (user) => !isReported(build(write(user)))
      );

      expect(missed).toEqual([]);
    });

    test("accepts any other user", () => {
      const reported = OTHER_USERS.filter((user) =>
        isReported(build(write(user)))
      );

      expect(reported).toEqual([]);
    });
  });
});

const withGlobalArg = (user: string, arg: string) =>
  `ARG U=${user}\nFROM node:22\n${arg}USER $U\n`;

describe("no-root-user with a variable", () => {
  test.each([
    ["is empty", `ARG U=\nUSER $U`],
    ["a plus leaves empty", `ARG DEV\nUSER \${DEV:+node}`],
    ["an ONBUILD declares", `ONBUILD ARG U=node\nUSER $U`],
    ["a later line declares", `USER $U\nARG U=node`],
  ])("that %s reports the empty user, which is root", (_name, lines) => {
    expect(isReported(inOneStage(`USER node\n${lines}`))).toBe(true);
  });

  test.each([
    ["may come from the build", `ARG UID\nUSER $UID`],
    ["must come from the build", `ARG U\nUSER \${U:?set U}`],
    ["holds one that may", `ARG UID\nENV RUN_AS=$UID\nUSER $RUN_AS:0`],
    ["BuildKit fills in", `ARG TARGETARCH\nUSER $TARGETARCH`],
    ["BuildKit cannot read", `USER "$U`],
    ["the base image may set", `USER $NB_USER`],
    ["the base image may set, with a group", `USER root\nUSER \${NB_UID}:0`],
  ])("that %s is not reported", (_name, lines) => {
    expect(isReported(inOneStage(lines))).toBe(false);
  });

  test("judges the user when only the group may come from the build", () => {
    expect(isReported(inOneStage(`ARG GID\nUSER 0:$GID`))).toBe(true);
    expect(isReported(inOneStage(`ARG GID\nUSER 1000:$GID`))).toBe(false);
  });

  test("brings an ARG from above the first FROM in only where it is named", () => {
    expect(isReported(withGlobalArg("node", "ARG U\n"))).toBe(false);
    expect(isReported(withGlobalArg("node", ""))).toBe(true);
    expect(isReported(withGlobalArg("root", "ARG U\n"))).toBe(true);
  });

  test("keeps the variables of another stage out", () => {
    expect(isReported("FROM a AS b\nARG U=node\nFROM node:22\nUSER $U\n")).toBe(
      true
    );
  });

  test("gives each word of an ENV the values from before it", () => {
    expect(isReported(inOneStage(`ENV U=root\nENV U=node V=$U\nUSER $V`))).toBe(
      true
    );
  });

  test("reads the words with the escape character of the file", () => {
    const lines = "ENV DIR=C:\\ U=node\nUSER $U";

    expect(isReported(`# escape=\`\n${inOneStage(lines)}`)).toBe(false);
    expect(isReported(`# escape=\`\n${inOneStage("USER ro`ot")}`)).toBe(true);
  });

  test("says what the user resolves to", () => {
    const [named] = check(inOneStage("ARG U=root\nUSER $U"));
    const [empty] = check(inOneStage("ENV U=\nUSER $U"));

    expect(named?.message).toStartWith(
      "The container runs as root, since 'USER $U' resolves to 'root' by default."
    );
    expect(empty?.message).toStartWith(
      "The container runs as root, since 'USER $U' resolves to no user, which is root, by default."
    );
  });
});

describe("resolveStages with build arguments", () => {
  const instructions = parseDockerfile(
    "ARG TAG=22\nFROM node:$TAG AS app\nARG U=node\nUSER $U\n"
  );

  const userWith = (args: [string, string | null][]) =>
    resolveStages(instructions, { buildArgs: new Map(args) }).at(-1)?.user
      ?.word;

  test("replaces a default with what the build passes", () => {
    expect(userWith([])?.text).toBe("node");
    expect(userWith([["U", "root"]])?.text).toBe("root");
    expect(userWith([["OTHER", "root"]])?.text).toBe("node");
  });

  test("leaves a value nobody knows as written", () => {
    expect(userWith([["U", null]])).toMatchObject({ known: 0, text: "$U" });
  });
});

describe("no-root-user on a large file", () => {
  const COUNT = 20_000;
  const BUDGET_MS = 1500;

  const linesOf = (write: (index: number) => string): string =>
    Array.from({ length: COUNT }, (_, index) => write(index)).join("\n");

  test.each([
    [
      "stages that each build on the one before",
      [
        linesOf((n) => `ARG V${n}=1`),
        "FROM a AS s0",
        linesOf((n) => `ARG V${n}`),
        linesOf((n) => `FROM s${n} AS s${n + 1}\nENV W${n}=1\nUSER $X`),
      ],
    ],
    [
      "stages that all build on one",
      [
        "FROM a AS b",
        linesOf((n) => `ENV V${n}=1`),
        linesOf(() => "FROM b\nUSER $X"),
      ],
    ],
  ])("reads %s in linear time", (_name, parts) => {
    const instructions = parseDockerfile(parts.join("\n"));

    expect(
      leastCpuMilliseconds(() => {
        resolveStages(instructions);
      }, BUDGET_MS)
    ).toBeLessThan(BUDGET_MS);
  });
});

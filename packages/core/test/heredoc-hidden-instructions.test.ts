import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const runsAsRoot = (lines: string[]): boolean =>
  runDockerfileRules(parseDockerfile(lines.join("\n")), "Dockerfile", []).some(
    ({ rule }) => rule === "docker-doctor/no-root-user"
  );

// A delimiter that starts with `#` is a comment to a scan that takes it for a
// line of the Dockerfile, so nothing else gives the difference away. The
// expected user is the one in the image config that BuildKit builds.
describe("a line that only looks like a heredoc opener", () => {
  test.each([
    "RUN true <<#x # it's",
    'RUN true <<#x # 5" pipe',
    "RUN echo \\ <<#x",
    `RUN echo "\${V^^}" <<#x`,
    `RUN echo \${V@Q} <<#x`,
    `RUN true <<#x\${V:-b}`,
    "RUN true x<<#x",
    "RUN true <<#x <<${V",
    `RUN true \${V:#a} <<#x`,
    `RUN true \${V:%a} <<#x`,
  ])("%s leaves the USER below it in the image", (run) => {
    expect(
      runsAsRoot(["FROM node:22", "USER node", run, "USER root", "#x"])
    ).toBe(true);
    expect(
      runsAsRoot(["FROM node:22", "USER root", run, "USER node", "#x"])
    ).toBe(false);
  });

  test.each([
    ["RUN true <<''", ""],
    [`RUN true <<#\${}`, `#\${}`],
  ])("%s opens nothing", (run, delimiter) => {
    expect(
      runsAsRoot(["FROM node:22", "USER node", run, "USER root", delimiter])
    ).toBe(true);
  });
});

// BuildKit looks for no heredoc in a command that is a JSON array.
describe("an opener in a flag", () => {
  const FLAG = `--chown=\${V:-\\ <<#x}`;

  test.each(["COPY", "ADD", "ONBUILD COPY"])(
    "opens nothing for a JSON array after %s",
    (keyword) => {
      expect(
        runsAsRoot([
          "FROM node:22",
          "USER node",
          `${keyword} ${FLAG} ["a", "/b"]`,
          "USER root",
        ])
      ).toBe(true);
    }
  );

  test.each(['[a, "/b"]', '\uFEFF["a", "/b"]'])(
    "opens a heredoc before %s, which is no JSON array",
    (rest) => {
      expect(
        runsAsRoot([
          "FROM node:22",
          "USER node",
          `COPY ${FLAG} ${rest}`,
          "USER root",
          "#x}",
        ])
      ).toBe(false);
    }
  );

  // The escape character takes the blank behind it into the flag.
  test("opens nothing when a backtick escapes a blank in the flag", () => {
    expect(
      runsAsRoot([
        "# escape=`",
        "FROM node:22",
        "USER node",
        `COPY --chown=\${V:-\` <<#x} ["a", "/b"]`,
        "USER root",
      ])
    ).toBe(true);
  });

  // BuildKit drops only blanks of ASCII before it looks for a flag.
  test("opens a heredoc behind a blank that makes it no flag", () => {
    expect(
      runsAsRoot([
        "FROM node:22",
        "USER node",
        `RUN \u00A0${FLAG} ["a", "/b"]`,
        "USER root",
        "#x}",
      ])
    ).toBe(false);
  });

  test.each([" \u0085", "\u0085", "\u00A0"])(
    "opens nothing when %j stands before the JSON array",
    (blank) => {
      expect(
        runsAsRoot([
          "FROM node:22",
          "USER node",
          `COPY ${FLAG}${blank}["a", "/b"]`,
          "USER root",
        ])
      ).toBe(true);
    }
  );
});

describe("a heredoc opener that is easy to miss", () => {
  test.each([
    { delimiter: "#a b", run: "RUN cat <<'#a b'" },
    { delimiter: "#a b", run: 'RUN cat <<"#a b"' },
    { delimiter: "#a b", run: "RUN cat <<#a\\ b" },
    { delimiter: "#x;", run: "RUN cat <<#x; true" },
    { delimiter: "#x)", run: "RUN (cat <<#x)" },
    { delimiter: "#x>/y", run: "RUN cat <<#x>/y" },
    { delimiter: "#x}", run: `RUN echo \${V:-a <<#x}` },
    { delimiter: "#$V", run: "RUN cat <<#$V" },
    { delimiter: `#\${@}`, run: `RUN cat <<#\${@}` },
    { delimiter: `#\${1}`, run: `RUN cat <<#\${1}` },
    { delimiter: "#$x", run: String.raw`RUN cat <<"#\$x"` },
    { delimiter: "a\\b", run: String.raw`RUN cat <<"a\\b"` },
    // Quotes and backslashes in the word behind a variable's name.
    { delimiter: `\${V/x/$}}`, run: `RUN echo \${V:-a <<\${V//x/'$'}}` },
    { delimiter: `\${V/x/a\\b}}`, run: `RUN echo \${V:-a <<\${V//x/'a\\b'}}` },
    { delimiter: "a\\\\b}", run: `RUN echo \${V#x <<'a\\b'}` },
    { delimiter: "a\\\\b}", run: `RUN echo \${V%x <<'a\\b'}` },
    { delimiter: "a\\b}", run: `RUN echo \${V#x <<a\\\\b}` },
    { delimiter: "a\\\\b/y}", run: `RUN echo \${V/x <<'a\\b'/y}` },
    { delimiter: "#a\\b", run: `RUN echo \${V#"x <<#a\\b"" y"}` },
    { delimiter: "#a\\b", run: `RUN echo \${V%"x <<#a\\b"" y"}` },
    { delimiter: "#a\\b", run: `RUN echo \${V/"x <<#a\\b"" y"/z}` },
    { delimiter: "#a\\b", run: `RUN echo \${V//"x <<#a\\b"" y"/z}` },
    { delimiter: "a\\b/y}", run: `RUN echo \${V/x <<a\\\\b/y}` },
    { delimiter: `\${W#a\\\\b}}`, run: `RUN echo \${V:-a <<\${W#"a\\b"}}` },
    // A `--` ends the flags of an instruction and is none of its words.
    { delimiter: "#x", run: "RUN -- cat <<#x" },
    { delimiter: "#x", run: "ONBUILD -- RUN cat <<#x" },
    { delimiter: "#x", run: "ONBUILD -- RUN -- cat <<#x" },
  ])("$run takes the USER below it as data", ({ delimiter, run }) => {
    expect(
      runsAsRoot(["FROM node:22", "USER root", run, "USER node", delimiter])
    ).toBe(true);
    expect(
      runsAsRoot(["FROM node:22", "USER node", run, "USER root", delimiter])
    ).toBe(false);
  });
});

describe("the lexer on a hostile line", () => {
  test("reads 20,000 variables nested in each other", () => {
    const depth = 20_000;
    const run = `RUN echo ${"${V:-".repeat(depth)}a <<#x${"}".repeat(depth)}`;

    expect(
      runsAsRoot([
        "FROM node:22",
        "USER root",
        run,
        "USER node",
        `#x${"}".repeat(depth)}`,
      ])
    ).toBe(true);
  });
});

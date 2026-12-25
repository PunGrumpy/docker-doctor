import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactSecretLines } from "../src/rules/redact-secrets";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import { cpuNow } from "./cpu-time";

const SECRET = "q7Zt41LmXw90";

const findings = (lines: string[]) =>
  runDockerfileRules(parseDockerfile(lines.join("\n")), "Dockerfile", []);

const rulesOnLine = (lines: string[], line: number) =>
  findings(lines)
    .filter((finding) => finding.line === line)
    .map(({ rule }) => rule);

// Each keyword once, with what some rule reports where one can.
const INSTRUCTIONS = [
  "ARG API_TOKEN=q7Zt41LmXw90",
  "FROM node AS build",
  "MAINTAINER someone",
  'SHELL ["/bin/bash", "-c"]',
  "LABEL a=b",
  "ENV API_TOKEN q7Zt41LmXw90",
  "ADD https://example.com/a.tar.gz /a",
  "COPY --from=busybox:latest /a /b",
  "RUN --network=host apt-get install curl",
  'RUN ["apt-get", "install", "curl"]',
  "RUN <<EOF\napt-get install curl\nEOF",
  "WORKDIR app",
  "VOLUME /data",
  "EXPOSE 22",
  "STOPSIGNAL SIGTERM",
  "HEALTHCHECK --interval=5s CMD true",
  "ONBUILD ENV API_TOKEN q7Zt41LmXw90",
  'ENTRYPOINT ["node"]',
  'CMD ["a.js"]',
  "USER root",
];

// BuildKit drops a `--` behind the flags of every instruction.
const LEAD_RE = /^(?<lead>[A-Z]+ (?:--\S+ )*)/u;

const withFlagEnd = (instruction: string): string =>
  instruction.replace(LEAD_RE, "$<lead>-- ");

const withoutRaw = (text: string) =>
  parseDockerfile(text).map(({ raw: _raw, ...rest }) => rest);

const asTriggers = (keyword: string, lines: string[]) => [
  "FROM node:22",
  ...lines.map((line) => `${keyword} ${line}`),
];

describe("a `--` that ends the flags of an instruction", () => {
  test.each([
    "USER -- root",
    "USER -- 0",
    "user  --\troot",
    "USER \\\n-- root",
  ])("%j runs the container as root", (user) => {
    expect(rulesOnLine(["FROM node:22", "USER node", user], 3)).toContain(
      "docker-doctor/no-root-user"
    );
  });

  test.each([
    `ENV -- API_TOKEN ${SECRET}`,
    `ENV -- API_TOKEN=${SECRET}`,
    `ONBUILD -- ENV API_TOKEN=${SECRET}`,
    `ONBUILD ENV -- API_TOKEN ${SECRET}`,
    `ONBUILD -- ENV -- API_TOKEN ${SECRET}`,
    `ENV --"" API_TOKEN ${SECRET}`,
    `ENV --''""\vAPI_TOKEN ${SECRET}`,
    `ENV --\fAPI_TOKEN ${SECRET}`,
    `ONBUILD --"" ENV --'' API_TOKEN ${SECRET}`,
    `ENV -- --API_TOKEN ${SECRET}`,
    `ENV --\rAPI_TOKEN ${SECRET}`,
    `ENV --""\rAPI_TOKEN ${SECRET}`,
    `ENV -- \u00A0API_TOKEN ${SECRET}`,
    `ENV \u00A0--_API_TOKEN ${SECRET}`,
    `ENV\v-- API_TOKEN ${SECRET}`,
    `ENV -- API_TOKEN\v${SECRET}`,
    `\u00A0ENV -- API_TOKEN\f${SECRET}`,
    `ONBUILD\vENV -- API_TOKEN\r${SECRET}`,
    `ONBUILD -- ENV\f--\vAPI_TOKEN ${SECRET}`,
  ])("%j sets a secret, which no reader sees", (env) => {
    expect(rulesOnLine(["FROM node:22", env], 2)).toContain(
      "docker-doctor/no-secrets-in-env"
    );
    expect(redactSecretLines([env]).join("\n")).not.toContain(SECRET);
  });

  // Each of them can start a line for a pattern. Reading the rest again from
  // each one takes a second.
  test("the code frame of 20,000 carriage returns takes under 300 ms", () => {
    const line = `${"\r".repeat(20_000)}x`;
    const start = cpuNow();

    expect(redactSecretLines([line])).toEqual([line]);
    expect(cpuNow() - start).toBeLessThan(300);
  });

  test.each(INSTRUCTIONS)("%j reads the same with it", (instruction) => {
    expect(withoutRaw(withFlagEnd(instruction))).toEqual(
      withoutRaw(instruction)
    );
  });

  test("a whole file has the same findings with one in every line", () => {
    expect(findings(INSTRUCTIONS.map(withFlagEnd))).toEqual(
      findings(INSTRUCTIONS)
    );
  });

  test("ONBUILD triggers have the same findings with one behind both keywords", () => {
    const triggers = INSTRUCTIONS.filter(
      (instruction) => !/^(?:FROM|MAINTAINER|ONBUILD)/u.test(instruction)
    );

    expect(
      findings(asTriggers("ONBUILD --", triggers.map(withFlagEnd)))
    ).toEqual(findings(asTriggers("ONBUILD", triggers)));
  });

  // No rule reads flags of these, so none has to know where they end.
  test.each([
    ["WORKDIR -- --app", "--app"],
    ["WORKDIR \u00A0--app", "--app"],
    ["USER -- --root", "--root"],
    ["ENV \u00A0--API_TOKEN x", "--API_TOKEN x"],
    ["ONBUILD WORKDIR -- --app", "WORKDIR --app"],
  ])("%j has the argument %j", (instruction, args) => {
    expect(parseDockerfile(instruction)[0]?.args).toBe(args);
  });

  // BuildKit reads bytes, and takes 0x85 and 0xA0 for blanks. These end in one.
  test.each(["\u00E0", "\u0420", "\u{1F605}", "\\\u00E0"])(
    "%j ends a flag",
    (letter) => {
      const lines = [
        "FROM node:22",
        `COPY --chown=\${V:-\\ <<#x}${letter}["a", "/b"]`,
        `RUN --mount=type=cache,target=/${letter}--network=host make`,
        "USER root",
      ];

      expect(rulesOnLine(lines, 3)).toContain(
        "docker-doctor/no-unsafe-build-features"
      );
      expect(rulesOnLine(lines, 4)).toContain("docker-doctor/no-root-user");
    }
  );

  // These have a blank with another byte behind it, and the last two end in a
  // blank as well.
  test.each(["\u2140", "\u{20140}", "\u{20005}", "\u{20020}"])(
    "%j starts the command",
    (letter) => {
      const lines = [
        "FROM node:22",
        `COPY --chown=\${V:-\\ <<#x}${letter}["a", "/b"]`,
        "USER node",
        `#x}${letter}[a,`,
        `RUN --mount=type=cache,target=/${letter}--network=host make`,
      ];

      expect(rulesOnLine(lines, 2)).toEqual([]);
      expect(rulesOnLine(lines, 5)).toEqual([]);
      expect(parseDockerfile(lines.join("\n"))).toHaveLength(3);
      expect(parseDockerfile(`CMD --x=${letter}["a"]`)[0]?.args).toBe(
        `--x= ${letter}["a"]`
      );
    }
  );

  test.each(["\\", "\\\\\\", "x\\"])(
    "%j before such a letter joins no flag with the command",
    (before) => {
      const letter = `${before}\u2140`;

      const lines = [
        "FROM node:22",
        `ADD --chown=1${letter} --checksum=sha256:${"0".repeat(64)} https://example.com/a /b`,
        `RUN --mount=type=cache,target=/${letter} --network=host make`,
      ];

      expect(rulesOnLine(lines, 2)).toEqual(["docker-doctor/no-add-remote"]);
      expect(rulesOnLine(lines, 3)).toEqual([]);
    }
  );

  // The command is `--network=host`, which is no flag there.
  test.each(["RUN -- --network=host make", "RUN \u00A0--network=host make"])(
    "%j passes no flag to BuildKit",
    (run) => {
      expect(rulesOnLine(["FROM node:22", run], 2)).toEqual([]);
    }
  );
});

import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { noRootUser, noSecretsInEnv } from "../src/rules/security";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import type { DockerfileInstruction } from "../src/types/index";

const DOCKERFILE = "Dockerfile";

// Only the text around it says that this one is a password.
const VALUE = ["plain", "value"].join("");

const scanFile = (instructions: DockerfileInstruction[]): string[] =>
  runDockerfileRules(instructions, DOCKERFILE, [DOCKERFILE]).map(
    ({ rule }) => rule
  );

// A caller can keep its own for more than one scan.
const CONTEXT = {};

const checkFile = (instructions: DockerfileInstruction[]): string[] =>
  [noSecretsInEnv, noRootUser]
    .flatMap((rule) => rule.check(instructions, DOCKERFILE, CONTEXT))
    .map(({ message }) => message);

describe("a scan reads the instructions as they are now", () => {
  const content = `FROM a:1\nARG U=root\nARG REG=acme\nUSER $U\n`;
  const password = ["notareal", "1"].join("");
  const secret = `ENV DB_PASSWORD=${password}`;

  test.each([
    [
      "an instruction is replaced",
      (instructions: DockerfileInstruction[], text: string) => {
        const [, instruction] = parseDockerfile(`FROM a:1\n${text}\n`);

        instructions[1] = instruction;
      },
    ],
    [
      "a field of an instruction is set",
      (instructions: DockerfileInstruction[], text: string) => {
        const [, instruction] = parseDockerfile(`FROM a:1\n${text}\n`);

        Object.assign(instructions[1], instruction);
      },
    ],
  ])("after %s", (_change, change) => {
    const scanned = parseDockerfile(content);

    expect(scanFile(scanned)).not.toContain(noSecretsInEnv.key);
    change(scanned, secret);
    expect(scanFile(scanned)).toContain(noSecretsInEnv.key);

    const checked = parseDockerfile(content);

    expect(checkFile(checked).join("\n")).toContain("resolves to 'root'");
    change(checked, `ARG API_TOKEN=${VALUE} U=root:$API_TOKEN`);

    const message = checkFile(checked).join("\n");

    expect(message).toContain("'USER $U' resolves to '***'");
    expect(message).not.toContain(VALUE);
  });
});

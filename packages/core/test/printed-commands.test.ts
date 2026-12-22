import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const rulesOf = (...instructions: string[]): string[] =>
  runDockerfileRules(
    parseDockerfile(
      ["FROM node:22.11.0-slim", "WORKDIR /app", ...instructions, ""].join("\n")
    ),
    "Dockerfile",
    []
  ).map(({ rule }) => rule.replace("docker-doctor/", ""));

// Each takes the place of COMMAND in turn.
const RULES = [
  ["order-layers", "npm install"],
  ["order-layers", "pip install flask"],
  ["use-multi-stage", "npm run build"],
  ["use-multi-stage", "cargo build"],
];

const casesOf = (scripts: string[]) =>
  RULES.flatMap(([rule, command]) =>
    scripts.map((script) => [rule, script.replaceAll("COMMAND", command)])
  );

describe("a command that a RUN only prints", () => {
  test.each(
    casesOf([
      'echo "Run COMMAND first"',
      "echo COMMAND",
      "printf 'COMMAND\\n' > /usage.txt",
      "true && echo 'COMMAND'",
      "true; echo 'COMMAND' \\\n  > /usage.txt",
      'if true; then echo "COMMAND"; else echo "COMMAND"; fi',
      '(echo "COMMAND")',
    ])
  )("gives no %s finding: %s", (rule, script) => {
    expect(rulesOf("COPY . .", `RUN ${script}`)).not.toContain(rule);
  });

  test("does not count as the install that a later one builds on", () => {
    const install = "RUN pip install .";

    const printed = rulesOf(
      'RUN echo "pip install flask"',
      "COPY . .",
      install
    );

    const run = rulesOf("RUN pip install flask", "COPY . .", install);

    expect(printed).toContain("order-layers");
    expect(run).not.toContain("order-layers");
  });
});

describe("a command that runs beside or inside an echo", () => {
  test.each(
    casesOf([
      "echo start && COMMAND",
      "COMMAND && echo done",
      'echo "$(COMMAND)"',
      "echo `COMMAND`",
      "echo 'COMMAND' | sh",
      'sh -c "COMMAND"',
      "<<EOF\ntrue; echo start\nCOMMAND\nEOF",
      "<<EOF\necho start\nCOMMAND\nEOF",
    ])
  )("gives a %s finding: %s", (rule, script) => {
    expect(rulesOf("COPY . .", `RUN ${script}`)).toContain(rule);
  });
});

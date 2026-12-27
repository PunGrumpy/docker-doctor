import { expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
  runComposeFiles,
} from "../src/index";

const FILE = "compose.yaml";

const lines = (type: string, model: string): (number | undefined)[] => {
  const yaml = `services:
  llm:
    provider:
      type: ${type}
      options:
        model: ${model}
`;

  return (
    runComposeFiles([
      {
        compose: readComposeFile(yaml, FILE),
        file: FILE,
        locate: createComposeLocator(yaml),
      },
    ]).get(FILE) ?? []
  )
    .filter(({ rule }) => rule === "docker-doctor/pin-model-version")
    .map(({ line }) => line);
};

const FIRST = 6;

const list = (...models: string[]) =>
  models.map((model) => `\n          - ${model}`).join("");

const MODELS = [
  ["ai/gemma3", true],
  ["ai/gemma3:latest", true],
  [`\${MODEL:-ai/gemma3}`, true],
  ["ai/gemma3:4B-Q4_0", false],
  [`\${MODEL}`, false],
] as const;

test.each(MODELS)("%s is judged alone and in a list", (model, floats) => {
  expect(lines("model", model)).toEqual(floats ? [FIRST] : []);
  expect(lines("model", `["${model}"]`)).toEqual(floats ? [FIRST] : []);
  expect(lines("model", list("ai/smollm2:360M-Q4_K_M", model))).toEqual(
    floats ? [FIRST + 2] : []
  );
});

test("each unpinned entry is reported at its line", () => {
  expect(
    lines("model", list("ai/gemma3", "ai/smollm2:360M-Q4_K_M", "ai/qwen3"))
  ).toEqual([FIRST + 1, FIRST + 3]);
});

test("the options of another provider name no model", () => {
  expect(lines("awesomecloud", "[ai/gemma3]")).toEqual([]);
});

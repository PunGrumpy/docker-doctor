import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  parseCompose,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { undefinedModelReference } from "../src/rules/compose-models";
import { runComposeFiles } from "../src/runners/compose-runner";

const FILE = "compose.yaml";
const RULE = "docker-doctor/undefined-model-reference";

const check = (yaml: string) =>
  undefinedModelReference.check(parseCompose(yaml, FILE), FILE, {
    locate: createComposeLocator(yaml),
  });

const source = (file: string, content: string) => ({
  compose: readComposeFile(content, file),
  file,
  locate: createComposeLocator(content),
});

describe("undefined-model-reference and the top-level include", () => {
  test("trusts a reference the included file may declare", () => {
    expect(
      check(`include:
  - models.yaml
services:
  app:
    image: nginx:1.27-alpine
    models: [llm]
`)
    ).toEqual([]);
  });

  test("trusts a mapping reference with a long-syntax include", () => {
    expect(
      check(`include:
  - path: ../models/compose.yaml
    project_directory: ../models
services:
  agent:
    image: my-agent:1.2.0
    models:
      gemma3:
        endpoint_var: MODEL_RUNNER_URL
models:
  other:
    model: ai/smollm2:360M-Q4_K_M
`)
    ).toEqual([]);
  });

  test("still reports with an empty include", () => {
    const diags = check(`include: []
services:
  app:
    image: nginx:1.27-alpine
    models: [llm]
`);

    expect(diags.map((d) => [d.rule, d.line])).toEqual([[RULE, 5]]);
  });

  test("an include in the base covers a reference in the override", () => {
    const results = runComposeFiles([
      source("compose.yaml", "include:\n  - models.yaml\nservices: {}\n"),
      source(
        "compose.override.yaml",
        "services:\n  app:\n    image: app:1.0\n    models: [llm]\n"
      ),
    ]);

    const references = [...results.values()]
      .flat()
      .filter((d) => d.rule === RULE);

    expect(references).toEqual([]);
  });
});

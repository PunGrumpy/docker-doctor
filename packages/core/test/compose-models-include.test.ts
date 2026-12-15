import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { runComposeFiles } from "../src/runners/compose-runner";

const SERVICE = "services:\n  app:\n    image: app:1.0\n    models: [llm]\n";

const undefinedModelFindings = (files: Record<string, string>): string[] => {
  const results = runComposeFiles(
    Object.entries(files).map(([file, content]) => ({
      compose: readComposeFile(content, file),
      file,
      locate: createComposeLocator(content),
    }))
  );

  return [...results].flatMap(([file, diagnostics]) =>
    diagnostics
      .filter(({ rule }) => rule === "docker-doctor/undefined-model-reference")
      .map(({ line }) => `${file}:${line}`)
  );
};

describe("undefined-model-reference with include", () => {
  test("is silent when include lists file names", () => {
    expect(
      undefinedModelFindings({
        "compose.yaml": `${SERVICE}include: [models.yaml]\n`,
      })
    ).toEqual([]);
  });

  test("is silent when include lists path mappings", () => {
    expect(
      undefinedModelFindings({
        "compose.yaml": `${SERVICE}include:\n  - path: models.yaml\n`,
      })
    ).toEqual([]);
  });

  test("is silent on the base when only the override has include", () => {
    expect(
      undefinedModelFindings({
        "compose.override.yaml": "include: [models.yaml]\n",
        "compose.yaml": SERVICE,
      })
    ).toEqual([]);
  });

  test.each([
    ["no include", ""],
    ["an empty include", "include: []\n"],
    ["a null include", "include:\n"],
  ])("reports the reference with %s", (_name, include) => {
    expect(
      undefinedModelFindings({ "compose.yaml": `${SERVICE}${include}` })
    ).toEqual(["compose.yaml:4"]);
  });
});

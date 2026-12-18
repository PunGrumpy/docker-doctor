import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { runComposeFiles } from "../src/runners/compose-runner";

const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;

const MISSING_SETTING_RULES = new Set([
  "docker-doctor/require-resource-limits",
  "docker-doctor/require-restart-policy",
]);

// Each missing-setting finding, as `file:line rule`.
const missingSettings = (files: Record<string, string>): string[] =>
  [
    ...runComposeFiles(
      Object.entries(files).map(([file, content]) => ({
        compose: readComposeFile(content, file),
        file,
        locate: createComposeLocator(content),
      }))
    ),
  ].flatMap(([file, diagnostics]) =>
    diagnostics
      .filter(({ rule }) => MISSING_SETTING_RULES.has(rule))
      .map(({ line, rule }) => `${file}:${line} ${rule.split("/")[1]}`)
  );

const INCLUDING_BASE = lines("include:", "  - t1/compose.yaml");

const PORTS_ONLY = lines(
  "services:",
  "  web:",
  '    ports: ["127.0.0.1:8080:80"]'
);

describe("services defined in a file the scan does not read", () => {
  test("an override that adds ports to an included service is not judged", () => {
    expect(
      missingSettings({
        "compose.override.yaml": PORTS_ONLY,
        "compose.yaml": INCLUDING_BASE,
      })
    ).toEqual([]);
  });

  test("a named overlay that adds ports to an included service is not judged", () => {
    expect(
      missingSettings({
        "compose.dev.yaml": PORTS_ONLY,
        "compose.yaml": INCLUDING_BASE,
      })
    ).toEqual([]);
  });

  test("an override service with its own image is judged when the base has include", () => {
    expect(
      missingSettings({
        "compose.override.yaml": lines(
          "services:",
          "  api:",
          "    image: myorg/api:1.0.0"
        ),
        "compose.yaml": INCLUDING_BASE,
      })
    ).toEqual([
      "compose.override.yaml:2 require-resource-limits",
      "compose.override.yaml:2 require-restart-policy",
    ]);
  });

  test("an override service is judged as before when the base has no include", () => {
    expect(
      missingSettings({
        "compose.override.yaml": PORTS_ONLY,
        "compose.yaml": lines(
          "services:",
          "  api:",
          "    image: myorg/api:1.0.0",
          "    restart: unless-stopped",
          "    mem_limit: 256m"
        ),
      })
    ).toEqual([
      "compose.override.yaml:2 require-resource-limits",
      "compose.override.yaml:2 require-restart-policy",
    ]);
  });

  test("a service with its own image that extends another file is judged when the base has include", () => {
    expect(
      missingSettings({
        "compose.yaml": lines(
          "include:",
          "  - t1/compose.yaml",
          "services:",
          "  api:",
          "    image: myorg/api:1.0.0",
          "    extends: {file: common.yaml, service: app}"
        ),
      })
    ).toEqual([
      "compose.yaml:4 require-resource-limits",
      "compose.yaml:4 require-restart-policy",
    ]);
  });
});

import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { runComposeFiles } from "../src/runners/compose-runner";

const SERVICE_NAME = /'(?<name>[^']+)'/u;

// Each no-privileged-service finding as its file, line and service.
const findings = (files: Record<string, string>) =>
  [
    ...runComposeFiles(
      Object.entries(files).map(([file, yaml]) => ({
        compose: readComposeFile(yaml, file),
        file,
        locate: createComposeLocator(yaml),
      }))
    ),
  ].flatMap(([file, diagnostics]) =>
    diagnostics
      .filter(({ rule }) => rule === "docker-doctor/no-privileged-service")
      .map(({ line, message }) => [
        file,
        line,
        SERVICE_NAME.exec(message)?.groups?.name,
      ])
  );

describe("a list entry that a service inherits", () => {
  test("is reported at the parent's entry when the child writes the list too", () => {
    expect(
      findings({
        "compose.yaml": `services:
  base:
    cap_add:
      - NET_ADMIN
      - ALL
  web:
    extends: base
    cap_add:
      - NET_RAW
`,
      })
    ).toEqual([
      ["compose.yaml", 5, "base"],
      ["compose.yaml", 5, "web"],
    ]);
  });

  test("is reported at the child's entry when only the child writes it", () => {
    expect(
      findings({
        "compose.yaml": `services:
  base:
    cap_add:
      - NET_ADMIN
      - NET_RAW
  web:
    extends: base
    cap_add:
      - NET_ADMIN
      - ALL
`,
      })
    ).toEqual([["compose.yaml", 10, "web"]]);
  });

  test("is reported at the parent's value when the child's is null", () => {
    expect(
      findings({
        "compose.yaml": `services:
  base:
    privileged: true
  web:
    extends: base
    privileged:
`,
      })
    ).toEqual([
      ["compose.yaml", 3, "base"],
      ["compose.yaml", 3, "web"],
    ]);
  });
});

describe("a value inherited in a base and override pair", () => {
  test("is reported on the base file that writes the list", () => {
    expect(
      findings({
        "compose.override.yaml": `services:
  web:
    restart: always
`,
        "compose.yaml": `services:
  base:
    cap_add:
      - ALL
  web:
    extends: base
`,
      })
    ).toEqual([
      ["compose.yaml", 4, "base"],
      ["compose.yaml", 4, "web"],
    ]);
  });

  test("does not reach a child of the base from the override's parent", () => {
    expect(
      findings({
        "compose.override.yaml": `services:
  base:
    privileged: true
    cap_add:
      - ALL
`,
        "compose.yaml": `services:
  base:
    cap_add:
      - NET_ADMIN
  web:
    extends: base
    cap_add:
      - NET_RAW
`,
      })
    ).toEqual([
      ["compose.override.yaml", 3, "base"],
      ["compose.override.yaml", 5, "base"],
    ]);
  });

  test("stays on a child when the override resets it on the parent", () => {
    expect(
      findings({
        "compose.override.yaml": `services:
  base:
    cap_add: !reset []
`,
        "compose.yaml": `services:
  base:
    cap_add:
      - ALL
  web:
    extends: base
`,
      })
    ).toEqual([["compose.yaml", 4, "web"]]);
  });

  test("does not reach a service whose parent comes from an include", () => {
    expect(
      findings({
        "compose.override.yaml": `services:
  app:
    privileged: true
`,
        "compose.yaml": `include:
  - common.yaml
services:
  web:
    extends: app
`,
      })
    ).toEqual([["compose.override.yaml", 3, "app"]]);
  });
});

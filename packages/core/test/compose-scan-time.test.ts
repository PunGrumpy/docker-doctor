import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { runComposeRules } from "../src/runners/compose-runner";
import { fingerprintDiagnostics } from "../src/runners/fingerprint";
import type { ComposeMapping, Diagnostic } from "../src/types/index";

const COMPOSE = "compose.yaml";

// A list of single-key mappings nested `depth` deep under an extension
// field, one level to a line, as a hostile pull request could write it.
const nested = (depth: number): string =>
  [
    "services:",
    "  web:",
    "    image: nginx",
    "    x-deep:",
    ...Array.from({ length: depth }, () => "     [{a: "),
    "      x",
    ...Array.from({ length: depth }, () => "     }]"),
    "",
  ].join("\n");

// Each service runs an untagged image and waits on the next one.
const dependentServices = (count: number): ComposeMapping => ({
  services: Object.fromEntries(
    Array.from({ length: count }, (_, index) => [
      `s${index}`,
      { depends_on: [`s${(index + 1) % count}`], image: `img${index}` },
    ])
  ),
});

// One service with `count` environment keys.
const largeEnvironment = (count: number): string =>
  [
    "services:",
    "  web:",
    "    image: nginx:1.27",
    "    environment:",
    ...Array.from({ length: count }, (_, index) => `      K${index}: v`),
    "",
  ].join("\n");

// `count` services, two lines each.
const manyServices = (count: number): string =>
  [
    "services:",
    ...Array.from({ length: count }, (_, index) => [
      `  s${index}:`,
      `    image: img${index}`,
    ]).flat(),
    "",
  ].join("\n");

const findingOn = (line: number): Diagnostic => ({
  file: COMPOSE,
  help: "",
  line,
  message: "",
  rule: "docker-doctor/pin-service-image",
  severity: "warning",
});

// The bounds sit between the two versions on any machine: the code before took
// 11 and 30 seconds on a fast laptop, and this code takes 3 and 4 seconds on
// a CI runner. Bun's default timeout of 5 seconds is too close to that.
const NESTED_LIMIT_MS = 8000;
const SERVICES_LIMIT_MS = 15_000;

// The code before took 13 and 30 seconds for the two large mappings, and
// this code takes 1 second and less on the same machine.
const LARGE_MAPPING_LIMIT_MS = 5000;
const TIMEOUT_MS = 60_000;

describe("scan time on a hostile Compose file", () => {
  test(
    "fingerprints findings in a file nested a thousand deep quickly",
    () => {
      const depth = 1000;
      const content = nested(depth);
      const start = performance.now();

      const fingerprinted = fingerprintDiagnostics(
        [findingOn(3), findingOn(depth + 4)],
        { [COMPOSE]: content }
      );

      expect(performance.now() - start).toBeLessThan(NESTED_LIMIT_MS);
      expect(new Set(fingerprinted.map((d) => d.fingerprint)).size).toBe(2);
    },
    TIMEOUT_MS
  );

  test(
    "reads a mapping of forty thousand keys quickly",
    () => {
      const count = 40_000;
      const content = largeEnvironment(count);
      const start = performance.now();

      const { document } = readComposeFile(content, COMPOSE);

      expect(performance.now() - start).toBeLessThan(LARGE_MAPPING_LIMIT_MS);
      expect(document).toMatchObject({
        services: { web: { environment: { K39999: "v" } } },
      });
    },
    TIMEOUT_MS
  );

  test(
    "finds the line of every service of forty thousand quickly",
    () => {
      const count = 40_000;
      const locate = createComposeLocator(manyServices(count));
      const start = performance.now();

      const lines = Array.from({ length: count }, (_, index) =>
        locate(["services", `s${index}`, "image"])
      );

      expect(performance.now() - start).toBeLessThan(LARGE_MAPPING_LIMIT_MS);
      expect(lines.at(-1)).toBe(2 * count + 1);
    },
    TIMEOUT_MS
  );

  // The locator stands in for one that answers at once, so the bound
  // counts the rules and the lookup of the service that writes each
  // finding, not the YAML locator's own search.
  test(
    "checks eight thousand dependent services quickly",
    () => {
      const count = 8000;
      const document = dependentServices(count);
      const start = performance.now();

      const diagnostics = runComposeRules(
        document,
        COMPOSE,
        undefined,
        undefined,
        () => 1
      );

      expect(performance.now() - start).toBeLessThan(SERVICES_LIMIT_MS);
      expect(diagnostics).toHaveLength(4 * count);
    },
    TIMEOUT_MS
  );
});

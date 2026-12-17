import { describe, expect, test } from "bun:test";

import { fingerprintDiagnostics } from "../src/runners/fingerprint";
import type { Diagnostic } from "../src/types/index";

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

const findingOn = (line: number): Diagnostic => ({
  file: COMPOSE,
  help: "",
  line,
  message: "",
  rule: "docker-doctor/pin-service-image",
  severity: "warning",
});

// The bounds are loose on purpose. CI runners are 5 to 10 times slower than
// a laptop, and these files took over 10 seconds before.
describe("scan time on a hostile Compose file", () => {
  test("fingerprints findings in a file nested a thousand deep quickly", () => {
    const depth = 1000;
    const content = nested(depth);
    const start = performance.now();

    const fingerprinted = fingerprintDiagnostics(
      [findingOn(3), findingOn(depth + 4)],
      { [COMPOSE]: content }
    );

    expect(performance.now() - start).toBeLessThan(1000);
    expect(new Set(fingerprinted.map((d) => d.fingerprint)).size).toBe(2);
  });
});

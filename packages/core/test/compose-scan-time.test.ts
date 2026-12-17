import { describe, expect, test } from "bun:test";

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

  // The locator stands in for one that answers at once, so the bound
  // counts the rules and the lookup of the service that writes each
  // finding, not the YAML locator's own search.
  test("checks eight thousand dependent services quickly", () => {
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

    expect(performance.now() - start).toBeLessThan(3000);
    expect(diagnostics).toHaveLength(4 * count);
  });
});

import { describe, expect, test } from "bun:test";

import { parseCompose } from "../src/parsers/compose-parser";
import { requireRestartPolicy } from "../src/rules/compose";

const FILE = "compose.yaml";

const composeWithRestart = (restart: string): string => `services:
  web:
    image: nginx:1.27
    restart: ${restart}
`;

const findings = (yaml: string): number =>
  requireRestartPolicy.check(parseCompose(yaml, FILE), FILE).length;

// Compose applies no restart policy when `restart` resolves to nothing.
describe("require-restart-policy and the value of restart", () => {
  test.each([
    ["left empty", ""],
    ["null", "null"],
    ["an empty string", '""'],
    ["a variable with an empty default", `"\${RESTART:-}"`],
  ])("reports restart %s", (_, restart) => {
    expect(findings(composeWithRestart(restart))).toBe(1);
  });

  test.each([
    ["a policy", "unless-stopped"],
    ['"no"', '"no"'],
    ["a variable with a default", `"\${RESTART:-always}"`],
    ["a variable with no default", `"\${RESTART}"`],
    ["a bare variable", '"$RESTART"'],
    ["a required variable", `"\${RESTART:?set a policy}"`],
  ])("accepts restart set to %s", (_, restart) => {
    expect(findings(composeWithRestart(restart))).toBe(0);
  });
});

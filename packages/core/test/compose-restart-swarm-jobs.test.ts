import { describe, expect, test } from "bun:test";

import { parseCompose } from "../src/parsers/compose-parser";
import { requireRestartPolicy } from "../src/rules/compose";

const FILE = "compose.yaml";

const checkMode = (mode: string) =>
  requireRestartPolicy.check(
    parseCompose(
      `services:
  batch:
    image: example/processor:1.0.0
    deploy:
      mode: ${mode}
`,
      FILE
    ),
    FILE
  );

describe("require-restart-policy and Swarm deploy modes", () => {
  test.each(["replicated-job", "global-job"])(
    "skips a %s, which runs to completion",
    (mode) => {
      expect(checkMode(mode)).toHaveLength(0);
    }
  );

  test.each(["replicated", "global"])(
    "reports a %s service with no restart policy",
    (mode) => {
      const diagnostics = checkMode(mode);

      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0].message).toContain("Service 'batch'");
    }
  );
});

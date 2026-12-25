import { describe, expect, test } from "bun:test";

import { readDockerfileIgnores } from "../src/parsers/dockerfile-ignores";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { applyIgnores } from "../src/runners/apply-ignores";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const FILE = "Dockerfile";

const linesOf = (content: string, rule: string) => {
  const instructions = parseDockerfile(content, FILE);

  return applyIgnores(
    runDockerfileRules(instructions, FILE, []),
    new Map([[FILE, readDockerfileIgnores(content, instructions)]])
  )
    .diagnostics.filter(
      (diagnostic) => diagnostic.rule === `docker-doctor/${rule}`
    )
    .map(({ line }) => line);
};

// A part of a Dockerfile that a build script puts below a FROM. These rules
// report the line of the last FROM, and such a file has none.
describe.each(["no-root-user", "require-labels"])(
  "%s on a Dockerfile without a FROM",
  (rule) => {
    test("points at the first instruction", () => {
      expect(linesOf("# Tools\n\nRUN make\nRUN make install\n", rule)).toEqual([
        3,
      ]);
    });

    test("is silenced by an ignore comment above the first instruction", () => {
      const content = `# docker-doctor-ignore ${rule}\nRUN make\n`;

      expect(linesOf(content, rule)).toEqual([]);
    });
  }
);

import { describe, expect, test } from "bun:test";

import {
  createIgnoreMatcher,
  expandIgnorePattern,
} from "../src/project-info/ignore";
import { leastCpuMilliseconds } from "./cpu-time";
import { createRandom } from "./random";

// Recorded from the matcher before adjacent `**/` segments were collapsed,
// then extended with the paths under a directory that a pattern's last
// segment names. Each pattern lists the paths below it must match, so a
// change to what a pattern means shows up here.
const PATHS = [
  "",
  "x",
  "q",
  "a/q",
  "a/b/q",
  "a/b/c/d/q",
  "x/y/z",
  "x/y/q",
  "a/x/y/z",
  "a/b/c/x/y/z",
  "x/x/y/z",
  "a/x/y/z/w",
  "Dockerfile",
  "a/Dockerfile",
  "a/b/Dockerfile",
  "examples/Dockerfile",
  "examples/a/b/Dockerfile",
  "vendor",
  "vendor/a",
  "docs/readme.md",
  "README.md",
  "a/b/README.md",
  "node_modules/x",
  "a/node_modules/x/y",
  "node_modules/a/x",
  "a/node_modules/b/c/x",
  "a/test/b",
  "test",
  "b.generated.ts",
  "a/b.generated.ts",
  "services/a/compose.yml",
  "services/ab/compose.yml",
  "api.dockerfile",
  "nested/api.dockerfile",
  "a/b",
  "a/a/b",
  "a/b/b",
  "a//b",
  "a/",
  "x/y",
] as const;

const PATTERN_MATCHES = [
  {
    matches: [
      "node_modules/x",
      "a/node_modules/x/y",
      "node_modules/a/x",
      "a/node_modules/b/c/x",
    ],
    pattern: "**/node_modules/**",
  },
  { matches: ["vendor/a"], pattern: "vendor/**" },
  { matches: ["docs/readme.md"], pattern: "docs/**" },
  {
    matches: ["docs/readme.md", "README.md", "a/b/README.md"],
    pattern: "**/*.md",
  },
  { matches: ["examples/Dockerfile"], pattern: "examples/*" },
  { matches: ["a/test/b"], pattern: "**/test/**" },
  {
    matches: ["b.generated.ts", "a/b.generated.ts"],
    pattern: "**/*.generated.*",
  },
  {
    matches: ["examples/Dockerfile", "examples/a/b/Dockerfile"],
    pattern: "examples/**/Dockerfile",
  },
  { matches: ["api.dockerfile"], pattern: "*.dockerfile" },
  { matches: ["services/a/compose.yml"], pattern: "services/?/compose.yml" },
  { matches: ["Dockerfile"], pattern: "Dockerfile" },
  { matches: ["vendor/a"], pattern: "./vendor/" },
  { matches: ["vendor/a"], pattern: "vendor/" },
  {
    matches: [
      "",
      "x",
      "q",
      "a/q",
      "a/b/q",
      "a/b/c/d/q",
      "x/y/z",
      "x/y/q",
      "a/x/y/z",
      "a/b/c/x/y/z",
      "x/x/y/z",
      "a/x/y/z/w",
      "Dockerfile",
      "a/Dockerfile",
      "a/b/Dockerfile",
      "examples/Dockerfile",
      "examples/a/b/Dockerfile",
      "vendor",
      "vendor/a",
      "docs/readme.md",
      "README.md",
      "a/b/README.md",
      "node_modules/x",
      "a/node_modules/x/y",
      "node_modules/a/x",
      "a/node_modules/b/c/x",
      "a/test/b",
      "test",
      "b.generated.ts",
      "a/b.generated.ts",
      "services/a/compose.yml",
      "services/ab/compose.yml",
      "api.dockerfile",
      "nested/api.dockerfile",
      "a/b",
      "a/a/b",
      "a/b/b",
      "a//b",
      "a/",
      "x/y",
    ],
    pattern: "**",
  },
  {
    matches: [
      "",
      "x",
      "q",
      "a/q",
      "a/b/q",
      "a/b/c/d/q",
      "x/y/z",
      "x/y/q",
      "a/x/y/z",
      "a/b/c/x/y/z",
      "x/x/y/z",
      "a/x/y/z/w",
      "Dockerfile",
      "a/Dockerfile",
      "a/b/Dockerfile",
      "examples/Dockerfile",
      "examples/a/b/Dockerfile",
      "vendor",
      "vendor/a",
      "docs/readme.md",
      "README.md",
      "a/b/README.md",
      "node_modules/x",
      "a/node_modules/x/y",
      "node_modules/a/x",
      "a/node_modules/b/c/x",
      "a/test/b",
      "test",
      "b.generated.ts",
      "a/b.generated.ts",
      "services/a/compose.yml",
      "services/ab/compose.yml",
      "api.dockerfile",
      "nested/api.dockerfile",
      "a/b",
      "a/a/b",
      "a/b/b",
      "a//b",
      "a/",
      "x/y",
    ],
    pattern: "**/",
  },
  {
    matches: [
      "Dockerfile",
      "a/Dockerfile",
      "a/b/Dockerfile",
      "examples/Dockerfile",
      "examples/a/b/Dockerfile",
    ],
    pattern: "**/Dockerfile",
  },
  {
    matches: [
      "a/b/q",
      "a/b/c/d/q",
      "a/b/c/x/y/z",
      "a/b/Dockerfile",
      "a/b/README.md",
      "a/node_modules/b/c/x",
      "a/test/b",
      "a/b",
      "a/a/b",
      "a/b/b",
      "a//b",
    ],
    pattern: "a/**/b",
  },
  {
    matches: [
      "x",
      "x/y/z",
      "x/y/q",
      "a/x/y/z",
      "a/b/c/x/y/z",
      "x/x/y/z",
      "a/x/y/z/w",
      "node_modules/x",
      "a/node_modules/x/y",
      "node_modules/a/x",
      "a/node_modules/b/c/x",
      "x/y",
    ],
    pattern: "**/**/x",
  },
  {
    matches: ["x/y/z", "a/x/y/z", "a/b/c/x/y/z", "x/x/y/z", "a/x/y/z/w"],
    pattern: "**/**/**/x/y/z",
  },
  {
    matches: ["x/y/z", "a/x/y/z", "a/b/c/x/y/z", "x/x/y/z", "a/x/y/z/w"],
    pattern: "**/**/**/**/**/**/x/y/z",
  },
  {
    matches: ["q", "a/q", "a/b/q", "a/b/c/d/q", "x/y/q"],
    pattern: "**/**/**/**/**/**/**/**/q",
  },
  {
    matches: ["docs/readme.md", "README.md", "a/b/README.md"],
    pattern: "**/**/*.md",
  },
  {
    matches: [
      "a/b/q",
      "a/b/c/d/q",
      "a/b/c/x/y/z",
      "a/b/Dockerfile",
      "a/b/README.md",
      "a/node_modules/b/c/x",
      "a/test/b",
      "a/b",
      "a/a/b",
      "a/b/b",
      "a//b",
    ],
    pattern: "a/**/**/b",
  },
  {
    matches: [
      "",
      "x",
      "q",
      "a/q",
      "a/b/q",
      "a/b/c/d/q",
      "x/y/z",
      "x/y/q",
      "a/x/y/z",
      "a/b/c/x/y/z",
      "x/x/y/z",
      "a/x/y/z/w",
      "Dockerfile",
      "a/Dockerfile",
      "a/b/Dockerfile",
      "examples/Dockerfile",
      "examples/a/b/Dockerfile",
      "vendor",
      "vendor/a",
      "docs/readme.md",
      "README.md",
      "a/b/README.md",
      "node_modules/x",
      "a/node_modules/x/y",
      "node_modules/a/x",
      "a/node_modules/b/c/x",
      "a/test/b",
      "test",
      "b.generated.ts",
      "a/b.generated.ts",
      "services/a/compose.yml",
      "services/ab/compose.yml",
      "api.dockerfile",
      "nested/api.dockerfile",
      "a/b",
      "a/a/b",
      "a/b/b",
      "a//b",
      "a/",
      "x/y",
    ],
    pattern: "**/**/**",
  },
  {
    matches: [
      "a/q",
      "a/b/q",
      "a/b/c/d/q",
      "a/x/y/z",
      "a/b/c/x/y/z",
      "a/x/y/z/w",
      "a/Dockerfile",
      "a/b/Dockerfile",
      "a/b/README.md",
      "a/node_modules/x/y",
      "a/node_modules/b/c/x",
      "a/test/b",
      "a/b.generated.ts",
      "a/b",
      "a/a/b",
      "a/b/b",
      "a//b",
      "a/",
    ],
    pattern: "a/**/**/**/",
  },
  {
    matches: [
      "a/x/y/z",
      "a/b/c/x/y/z",
      "x/x/y/z",
      "a/x/y/z/w",
      "node_modules/x",
      "a/node_modules/x/y",
      "node_modules/a/x",
      "a/node_modules/b/c/x",
    ],
    pattern: "**/***/x",
  },
  { matches: ["x/y/z", "x/y/q", "x/x/y/z", "x/y"], pattern: "x/**/**/**/**/y" },
  {
    matches: [
      "Dockerfile",
      "a/Dockerfile",
      "a/b/Dockerfile",
      "examples/Dockerfile",
      "examples/a/b/Dockerfile",
    ],
    pattern: "./**/**/Dockerfile",
  },
  {
    matches: [
      "node_modules/x",
      "a/node_modules/x/y",
      "node_modules/a/x",
      "a/node_modules/b/c/x",
    ],
    pattern: "**/**/node_modules/**/**/x",
  },
] as const;

describe("createIgnoreMatcher", () => {
  test.each(PATTERN_MATCHES)(
    "$pattern matches the same paths as before",
    ({ pattern, matches }) => {
      const isIgnored = createIgnoreMatcher([pattern]);

      expect(PATHS.filter((path) => isIgnored(path))).toEqual([...matches]);
    }
  );

  // One regex over a 20,000 character path. The old stacked groups took about
  // 470 ms here and the collapsed group takes under 1 ms. The bound is loose
  // because CI runners are 5 to 10 times slower than a developer machine.
  test("repeated **/ segments match a long path without stalling", () => {
    const isIgnored = createIgnoreMatcher(["**/**/**/**/**/**/x/y/z"]);
    const path = `${"a/".repeat(10_000)}x/y/q`;

    const elapsed = leastCpuMilliseconds(() => {
      expect(isIgnored(path)).toBe(false);
    }, 50);

    expect(elapsed).toBeLessThan(50);
  });

  // A RegExp took 10 seconds for the first of these on one name.
  test.each(["*a*a*a*a*b", "**a**a**a**a**b", "*?*?*?*?*b"])(
    "%s matches a long name without stalling",
    (pattern) => {
      const isIgnored = createIgnoreMatcher([pattern]);
      const name = "a".repeat(200);

      const elapsed = leastCpuMilliseconds(() => {
        expect(isIgnored(name)).toBe(false);
      }, 50);

      expect(elapsed).toBeLessThan(50);
      expect(isIgnored(`${name}b`)).toBe(true);
    }
  );

  test("a ? matches a character of two code units", () => {
    expect(createIgnoreMatcher(["?.yaml"])("\u{1F433}.yaml")).toBe(true);
    expect(createIgnoreMatcher(["??.yaml"])("\u{1F433}.yaml")).toBe(false);
  });

  // Half of the whale is no character of the path. A pattern with three `*` in
  // one segment is matched in another way than the others.
  test.each([
    ["\uD83D*/**", "\u{1F433}/Dockerfile"],
    ["*\uDC33", "\u{1F433}"],
    ["**a**\uD83D**", "a\u{1F433}"],
    ["*?*?*\uDC33", "ab\u{1F433}"],
  ])("%j does not match %j", (pattern, path) => {
    expect(createIgnoreMatcher([pattern])(path)).toBe(false);
  });

  test.each([
    ["\u{1F433}*/**", "\u{1F433}/Dockerfile"],
    ["*?*?*\u{1F433}", "ab\u{1F433}"],
    ["**a**\uD83D**", "a\uD83D"],
    ["***é", "\u{1F433}é"],
  ])("%j matches %j", (pattern, path) => {
    expect(createIgnoreMatcher([pattern])(path)).toBe(true);
  });

  test.each([
    ["a*a", "a"],
    ["ab**bc", "abc"],
    ["a/**/b", "a/xb"],
    ["*b*", "ab/c"],
    ["**/a*", "a/b"],
    ["a*/b", "a/c/b"],
    ["a?", "a/"],
  ])("%s does not match %s", (pattern, path) => {
    expect(createIgnoreMatcher([pattern])(path)).toBe(false);
  });

  const ANSWERS = 4000;

  test("a pattern matches what its RegExp would, however many wildcards", () => {
    const random = createRandom(20_261_229);

    const write = (parts: readonly string[], most: number) =>
      Array.from(
        { length: 1 + Math.floor(random() * most) },
        () => parts[Math.floor(random() * parts.length)]
      ).join("");

    for (let index = 0; index < ANSWERS; index += 1) {
      const pattern = write(
        ["*", "**", "**/", "/", "a", "b", "?", "\u{1F433}", "\uD83D"],
        9
      );

      const path = write(
        ["/", "a", "b", "ab", "\u{1F433}", "\uD83D", "\uDC33", "\n"],
        8
      );

      const answers = expandIgnorePattern(pattern).some((glob) => {
        const source = glob.replaceAll(/(?:\*\*\/)+|\*\*|[*?]/gu, (part) => {
          if (part.endsWith("/")) {
            return "(?:[^/]*/)*";
          }

          return (
            new Map([
              ["**", ".*"],
              ["*", "[^/]*"],
            ]).get(part) ?? "[^/]"
          );
        });

        return new RegExp(`^${source}$`, "u").test(path);
      });

      expect([pattern, path, createIgnoreMatcher([pattern])(path)]).toEqual([
        pattern,
        path,
        answers,
      ]);
    }
  });

  test("repeated **/ segments still match a long path they cover", () => {
    const isIgnored = createIgnoreMatcher(["**/**/**/**/**/**/x/y/z"]);

    expect(isIgnored(`${"a/".repeat(100_000)}x/y/z`)).toBe(true);
  });
});

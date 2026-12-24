import { expect, test } from "bun:test";

import { redactSecretLines } from "../src/rules/redact-secrets";
import { createRandom } from "./random";

const SECRET = "Zq7xK9mPw2Lr8Tn4";
const INSTRUCTIONS = ["ENV", "env", "ONBUILD ENV", "LABEL"];

const VALUES = [
  `\${A:-${SECRET}} b`,
  `\${A-${SECRET}} b`,
  `\${A:+${SECRET}} b`,
  `\${A:-\${B:-${SECRET}}} b`,
  `\${A} ${SECRET} b`,
  `$A ${SECRET}`,
  `"\${A} ${SECRET} b"`,
  `"\${A:-${SECRET}} b"`,
  `\${A:-${SECRET}} \${B:-c}`,
  `\${A:-"${SECRET}"} b`,
];

test.each(
  INSTRUCTIONS.flatMap((instruction) =>
    VALUES.flatMap((value) => [
      { before: `${instruction} API_TOKEN `, value },
      { before: `${instruction} NOTE hi\n${instruction} API_TOKEN \t`, value },
    ])
  )
)("the literal behind $before is not shown in $value", ({ before, value }) => {
  const lines = ["FROM alpine:3.21", ...`${before}${value}`.split("\n")];

  expect(redactSecretLines(lines).join("\n")).not.toContain(SECRET);
  expect(redactSecretLines(lines.slice(1)).join("\n")).not.toContain(SECRET);
});

test("a value of references alone is shown", () => {
  const lines = [
    "ENV API_TOKEN $A $B",
    `ENV API_TOKEN \${A:-\${B}} $C`,
    `ENV API_TOKEN "\${A:?}-$B"`,
  ];

  expect(redactSecretLines(lines)).toEqual(lines);
});

// Each part of the value is a reference, a default or a literal, in any order.
test("no literal in the legacy form is shown, in any order", () => {
  const roll = createRandom(11);

  const parts = [
    `\${A}`,
    `\${B}`,
    `\${C:-${SECRET}}`,
    `\${D:+${SECRET}}`,
    SECRET,
  ];

  const joins = [" ", "  ", "-", ""];

  const pick = (items: readonly string[]): string =>
    items[Math.floor(roll() * items.length)];

  for (let round = 0; round < 2000; round += 1) {
    const value = Array.from(
      { length: 1 + Math.floor(roll() * 5) },
      () => pick(parts) + pick(joins)
    ).join("");

    const line = `${pick(INSTRUCTIONS)} DB_PASSWORD ${value}`;
    const [shown] = redactSecretLines([line]);

    expect({ leaks: shown.includes(SECRET), line }).toEqual({
      leaks: false,
      line,
    });
  }
});

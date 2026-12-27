import { describe, expect, test } from "bun:test";

import { requireResourceLimits } from "../src/rules/compose";
import type { ComposeMapping, ComposeValue } from "../src/types/index";

const findings = (config: ComposeMapping) =>
  requireResourceLimits.check(
    { services: { web: { image: "nginx:1.27", ...config } } },
    "compose.yaml"
  ).length;

const PLACES: [string, (value: ComposeValue) => ComposeMapping][] = [
  ["mem_limit", (value) => ({ mem_limit: value })],
  ["cpus", (value) => ({ cpus: value })],
  ["cpu_quota", (value) => ({ cpu_quota: value })],
  [
    "deploy memory",
    (value) => ({ deploy: { resources: { limits: { memory: value } } } }),
  ],
  [
    "deploy cpus",
    (value) => ({ deploy: { resources: { limits: { cpus: value } } } }),
  ],
];

const NO_LIMIT: ComposeValue[] = [
  0,
  -1,
  "0",
  "0b",
  "0 GB",
  "0.0",
  ".0",
  "00",
  "+0",
  "-1",
  " 0 ",
  "",
  null,
  `\${LIMIT:-0}`,
  `\${LIMIT-0m}`,
  `\${LIMIT:-\${OTHER:-0}}`,
];

const LIMIT: ComposeValue[] = [
  1,
  0.5,
  "1",
  "0.5",
  ".5",
  "0.25g",
  "512m",
  `\${LIMIT:-0.5}`,
  `\${LIMIT:-512m}`,
  `\${LIMIT}`,
  `\${LIMIT:-}`,
  `\${LIMIT:?set it}`,
  "$LIMIT",
];

describe.each(PLACES)("require-resource-limits and %s", (_place, config) => {
  test.each(NO_LIMIT)("%p is no limit", (value) => {
    expect(findings(config(value))).toBe(1);
  });

  test.each(LIMIT)("%p is a limit", (value) => {
    expect(findings(config(value))).toBe(0);
  });
});

test("a limit of zero beside a real one changes nothing", () => {
  expect(findings({ cpus: "0", mem_limit: "512m" })).toBe(0);
});

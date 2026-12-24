import { describe, expect, test } from "bun:test";

import { noExposedUnauthenticatedService } from "../src/rules/compose-ports";
import type { ComposeMapping } from "../src/types/index";

const findings = (config: ComposeMapping): number =>
  noExposedUnauthenticatedService.check(
    {
      services: {
        db: { image: "qdrant/qdrant:v1.15.0", ports: ["6333:6333"], ...config },
      },
    },
    "compose.yaml"
  ).length;

const KEYS = ["QDRANT__SERVICE__API_KEY", "QDRANT__SERVICE__READ_ONLY_API_KEY"];

const forms = (key: string, value: string): ComposeMapping[] => [
  { environment: { [key]: value } },
  { environment: [`${key}=${value}`] },
];

describe.each(KEYS)("%s", (key) => {
  test.each([
    `\${KEY}`,
    `\${KEY:?}`,
    "$KEY",
    `\${KEY:-fallback-key}`,
    "literal-key",
  ])("%p turns authentication on", (value) => {
    expect(forms(key, value).map(findings)).toEqual([0, 0]);
  });

  test.each(["", " ", `\${KEY:-}`, `\${KEY-}`, `\${KEY:-\${OTHER:-}}`])(
    "%p leaves it off",
    (value) => {
      expect(forms(key, value).map(findings)).toEqual([1, 1]);
    }
  );

  test("a bare name takes the value of the host", () => {
    expect(findings({ environment: [key] })).toBe(0);
    expect(findings({ environment: { [key]: null } })).toBe(0);
  });
});

describe.each(["configs", "secrets"])("an entry of %s", (root) => {
  test.each([
    { source: "qd", target: "/qdrant/config/production.yaml" },
    { source: "qd", target: "/qdrant/config/local.yaml" },
    { source: "qd", target: `\${DIR:-/qdrant/config}/local.yaml` },
  ])("%p can carry the key", (grant) => {
    expect(findings({ [root]: [grant] })).toBe(0);
  });

  test.each([
    "qd",
    { source: "qd" },
    { source: "qd", target: "/etc/qdrant.yaml" },
    { source: "qd", target: "/qdrant/config-old/local.yaml" },
  ])("%p is not read by Qdrant", (grant) => {
    expect(findings({ [root]: [grant] })).toBe(1);
  });
});

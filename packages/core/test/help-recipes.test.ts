import { describe, expect, test } from "bun:test";

import { requireHealthcheck } from "../src/rules/best-practices";

describe("require-healthcheck help", () => {
  const { help } = requireHealthcheck;

  test("does not probe with curl, which slim images lack", () => {
    expect(help).not.toContain("CMD curl");
  });

  test("names a Node probe and a wget probe for Alpine", () => {
    expect(help).toContain('CMD ["node", "-e"');
    expect(help).toContain("CMD wget -q --spider");
  });
});

import { describe, expect, test } from "bun:test";

import { requireHealthcheck } from "../src/rules/best-practices";
import { avoidDevDependencies } from "../src/rules/image-size";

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

describe("avoid-dev-dependencies help", () => {
  test("prunes with --omit=dev, not the deprecated --production", () => {
    expect(avoidDevDependencies.help).toContain("npm prune --omit=dev");
    expect(avoidDevDependencies.help).not.toContain("--production");
  });
});

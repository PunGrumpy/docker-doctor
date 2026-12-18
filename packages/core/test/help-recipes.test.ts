import { describe, expect, test } from "bun:test";

import { requireHealthcheck } from "../src/rules/best-practices";
import { avoidDevDependencies } from "../src/rules/image-size";
import { useDockerignore } from "../src/rules/performance";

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

describe("use-dockerignore help", () => {
  const { help } = useDockerignore;

  test("names the places BuildKit reads the ignore file from", () => {
    expect(help).toContain("root of the build context");
    expect(help).toContain("<Dockerfile name>.dockerignore");
  });

  test("does not send it beside a Dockerfile in another directory", () => {
    expect(help).not.toContain("same directory as the Dockerfile");
  });
});

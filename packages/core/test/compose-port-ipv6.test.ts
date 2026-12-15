import { describe, expect, test } from "bun:test";

import { publishedOnAllInterfaces } from "../src/rules/compose-ports";

describe("the host address of a short-syntax port", () => {
  test.each([
    "::0:11434:11434",
    "[::0]:11434:11434",
    "0:0:0:0:0:0:0:0:11434:11434",
    "::ffff:0.0.0.0:11434:11434",
    "[::FFFF:0.0.0.0]:11434:11434",
    `\${IP:-::0}:11434:11434`,
  ])("%s binds every interface", (port) => {
    expect(publishedOnAllInterfaces(port)).toBe(true);
  });

  test.each([
    "fe80::1:11434:11434",
    "::ffff:127.0.0.1:11434:11434",
    "127.0.0.1::11434",
    `\${IP:-::1}:11434:11434`,
  ])("%s binds one address", (port) => {
    expect(publishedOnAllInterfaces(port)).toBe(false);
  });
});

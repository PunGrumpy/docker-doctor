import { describe, expect, test } from "bun:test";

import { createComposeLocator } from "../src/parsers/compose-parser";

describe("createComposeLocator with merge keys", () => {
  test("a merged key points at the merge key of the mapping that pulls it in", () => {
    const source = [
      "x-sec: &sec",
      "  privileged: true",
      "services:",
      "  web:",
      "    image: nginx:1.27",
      "    <<: *sec",
      "",
    ].join("\n");

    const locate = createComposeLocator(source);

    expect(locate(["services", "web", "privileged"])).toBe(6);
    expect(locate(["services", "web", "image"])).toBe(5);
  });

  test("a flow mapping with a merge key resolves the same way", () => {
    const source = [
      "x-sec: &sec {privileged: true}",
      "services:",
      "  web: {<<: *sec, image: nginx:1.27}",
      "",
    ].join("\n");

    expect(
      createComposeLocator(source)(["services", "web", "privileged"])
    ).toBe(3);
  });

  test("a key the mapping sets itself keeps its own line over a merged one", () => {
    const source = [
      "x-sec: &sec",
      "  privileged: true",
      "services:",
      "  web:",
      "    <<: *sec",
      "    privileged: false",
      "",
    ].join("\n");

    expect(
      createComposeLocator(source)(["services", "web", "privileged"])
    ).toBe(6);
  });

  test("a merge of several anchors finds a key in any of them", () => {
    const source = [
      "x-a: &a",
      "  image: nginx:1.27",
      "x-b: &b",
      "  privileged: true",
      "services:",
      "  web:",
      "    <<: [*a, *b]",
      "",
    ].join("\n");

    expect(
      createComposeLocator(source)(["services", "web", "privileged"])
    ).toBe(7);
  });

  test("a path that continues inside a merged value stays at the merge key", () => {
    const source = [
      "x-env: &env",
      "  environment:",
      "    DB_PASSWORD: hunter2hunter2",
      "services:",
      "  web:",
      "    image: nginx:1.27",
      "    <<: *env",
      "",
    ].join("\n");

    expect(
      createComposeLocator(source)([
        "services",
        "web",
        "environment",
        "DB_PASSWORD",
      ])
    ).toBe(7);
  });

  test("a key in neither the mapping nor its merged anchors has no line", () => {
    const source = [
      "x-sec: &sec",
      "  privileged: true",
      "services:",
      "  web:",
      "    <<: *sec",
      "",
    ].join("\n");

    expect(
      createComposeLocator(source)(["services", "web", "cap_add"])
    ).toBeUndefined();
  });
});

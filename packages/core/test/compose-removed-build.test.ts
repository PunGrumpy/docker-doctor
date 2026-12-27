import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
  runComposeFiles,
} from "../src/index";

const BASE = "compose.yaml";
const OVERRIDES = ["compose.override.yaml", "compose.prod.yaml"];

const scan = (files: Record<string, string>) =>
  [
    ...runComposeFiles(
      Object.entries(files).map(([file, yaml]) => ({
        compose: readComposeFile(yaml, file),
        file,
        locate: createComposeLocator(yaml),
      }))
    ),
  ].flatMap(([file, diagnostics]) =>
    diagnostics.flatMap(({ line, rule }) =>
      rule === "docker-doctor/pin-service-image" ? [`${file}:${line}`] : []
    )
  );

const base = (settings: string) => `services:
  app:
    build: .
    ${settings}
`;

const override = (settings: string) => `services:
  app:
    restart: always
    ${settings}
`;

describe.each(OVERRIDES)("%s that removes a build", (file) => {
  test.each(["acme/app", "acme/app:latest", `acme/app:\${TAG:-latest}`])(
    "leaves %s to be pulled",
    (image) => {
      for (const removal of ["build: !reset null", "build: !reset"]) {
        expect(
          scan({ [BASE]: base(`image: ${image}`), [file]: override(removal) })
        ).toEqual([`${file}:4`]);
      }
    }
  );

  test.each([
    ["a pinned image", "image: acme/app:1.4.2", "build: !reset null"],
    ["no image", "init: true", "build: !reset null"],
    ["another build", "image: acme/app", "build: !override { context: ./b }"],
    ["the build", "image: acme/app", "init: true"],
    [
      "a pinned image of its own",
      "image: acme/app",
      "{ build: !reset null, image: acme/app:1.4.2 }",
    ],
    [
      "a policy that never pulls",
      "image: acme/app\n    pull_policy: never",
      "build: !reset null",
    ],
  ])("is silent when it leaves %s", (_, setting, removal) => {
    const yaml = removal.startsWith("{")
      ? `services:\n  app: ${removal}\n`
      : override(removal);

    expect(scan({ [BASE]: base(setting), [file]: yaml })).toEqual([]);
  });

  test("reports an image of its own once, at its line", () => {
    expect(
      scan({
        [BASE]: base("image: acme/app"),
        [file]: override("build: !reset null\n    image: acme/other"),
      })
    ).toEqual([`${file}:5`]);
  });

  test("is silent when another service builds the image", () => {
    const yaml = `${base("image: acme/app")}  worker:\n    build: .\n    image: acme/app\n`;

    expect(
      scan({ [BASE]: yaml, [file]: override("build: !reset null") })
    ).toEqual([]);
  });
});

import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { pinServiceImage } from "../src/rules/compose";
import { runComposeFiles } from "../src/runners/compose-runner";

const FILE = "compose.yaml";
const OVERRIDE = "compose.override.yaml";

const findings = (files: Record<string, string>) =>
  [
    ...runComposeFiles(
      Object.entries(files).map(([file, yaml]) => ({
        compose: readComposeFile(yaml, file),
        file,
        locate: createComposeLocator(yaml),
      }))
    ),
  ].flatMap(([file, diagnostics]) =>
    diagnostics
      .filter(({ rule }) => rule === pinServiceImage.key)
      .map(({ line, message }) => ({ file, line, message }))
  );

const locations = (files: Record<string, string>) =>
  findings(files).map(({ file, line }) => `${file}:${line}`);

const withPolicies = (service: string, step: string) => `services:
  web:
    image: nginx:1.27
    pull_policy: ${service}
    pre_start:
      - image: busybox
        pull_policy: ${step}
`;

const withStepImage = (image: string) => `services:
  web:
    pre_start:
      - image: ${image}
`;

describe("pin-service-image and pre_start steps", () => {
  test("reports the image of a step at its line", () => {
    expect(
      findings({
        [FILE]: `services:
  web:
    image: nginx:1.27
    pre_start:
      - command: ./migrate.sh
      - image: busybox
        command: ./chown.sh
`,
      })
    ).toEqual([
      {
        file: FILE,
        line: 6,
        message:
          "Service 'web' pre_start step 2 image 'busybox' does not specify a tag. Every pull may fetch a different image.",
      },
    ]);
  });

  test("skips a pinned image and a step that runs the service's image", () => {
    expect(
      locations({
        [FILE]: `services:
  web:
    build: .
    pre_start:
      - command: ./migrate.sh
      - image: busybox:1.37
`,
      })
    ).toEqual([]);
  });

  test("skips a step that runs an image the project builds", () => {
    expect(
      locations({
        [FILE]: `services:
  web:
    build: .
    image: myapp
    pre_start:
      - image: myapp
`,
      })
    ).toEqual([]);
  });

  test("a step takes the service's pull_policy unless it sets its own", () => {
    expect(locations({ [FILE]: withPolicies("never", "") })).toEqual([]);
    expect(locations({ [FILE]: withPolicies("always", "never") })).toEqual([]);
    expect(locations({ [FILE]: withPolicies("never", "always") })).toEqual([
      "compose.yaml:6",
    ]);
  });

  test("reports each step on the file that writes it", () => {
    expect(
      locations({
        [FILE]: withStepImage("busybox"),
        [OVERRIDE]: withStepImage("alpine:latest"),
      })
    ).toEqual(["compose.yaml:4", "compose.override.yaml:4"]);
  });

  test("reports an inherited step at the parent's line", () => {
    expect(
      locations({
        [FILE]: `services:
  base:
    pre_start:
      - command: ./migrate.sh
      - image: busybox
  web:
    extends: base
    pre_start:
      - command: ./seed.sh
`,
      })
    ).toEqual(["compose.yaml:5", "compose.yaml:5"]);
  });
});

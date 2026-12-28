import { describe, expect, test } from "bun:test";
import path from "node:path";

import { createRandom } from "./random";
import { checkRewrites } from "./relations";
import { checkFileOrder, SEARCHES } from "./searches";

const SEED = 20_261_228;
const INPUTS = 60;
const TIMEOUT_MS = 120_000;

const buildsHere = (name: string): string =>
  `services:\n  ${name}:\n    build: {context: ., target: app}\n`;

describe("a file that says the same gives the same findings", () => {
  test.each(Object.entries(SEARCHES))(
    `${INPUTS} inputs of %s`,
    (_name, search) => {
      const faults = Array.from({ length: INPUTS }, (_input, index) =>
        search(createRandom(SEED, index))
      ).flat();

      expect(faults).toEqual([]);
    },
    TIMEOUT_MS
  );

  test("two services build a Dockerfile whose user is empty", () => {
    expect(
      checkFileOrder(
        [
          ["compose.yaml", buildsHere("web")],
          ["compose.prod.yaml", buildsHere("api")],
        ],
        [
          [
            "Dockerfile",
            "ARG RUNNER=0\nFROM base AS app\nUSER $RUNNER\nFROM base\nUSER app\n",
          ],
        ]
      )
    ).toEqual([]);
  });

  // An alias that the search adds must not be a name the file uses already.
  test("a stage builds on an image with the name of an added alias", () => {
    expect(
      checkRewrites({
        content: [
          "FROM base AS build",
          "RUN apt-get update && apt-get install -y curl",
          "FROM zz-build",
          "COPY --from=zz-unused /a /a",
          "RUN --mount=from=zz-0,target=/b npm install",
        ].join("\n"),
        kind: "dockerfile",
      })
    ).toEqual([]);
  });

  // order-layers does not split a quoted script at its `||`, so it reads the
  // second command as packages of the first.
  test.failing("an install of the project with a fallback in sh -c", () => {
    expect(
      checkRewrites({
        content: [
          "FROM base",
          "RUN pip install --no-cache-dir flask",
          "COPY . /app",
          "RUN pip install . || true",
        ].join("\n"),
        kind: "dockerfile",
      })
    ).toEqual([]);
  });
});

const SEARCH = path.join(import.meta.dirname, "search.ts");

test.each([
  ["10_000"],
  ["-5"],
  ["1.5"],
  ["ten"],
  [""],
  ["9007199254740993"],
  ["9".repeat(309)],
])("the search refuses %j as a number of inputs", (inputs) => {
  const { exitCode, stderr } = Bun.spawnSync([
    process.execPath,
    SEARCH,
    "dockerfile-rewrites",
    "1",
    inputs,
  ]);

  expect(exitCode).not.toBe(0);
  expect(stderr.toString()).toContain("is not a whole number");
});

import { describe, expect, test } from "bun:test";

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

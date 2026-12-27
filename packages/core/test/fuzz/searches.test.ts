import { describe, expect, test } from "bun:test";

import { createRandom } from "./random";
import { SEARCHES } from "./searches";

const SEED = 20_261_228;
const INPUTS = 60;
const TIMEOUT_MS = 120_000;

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
});

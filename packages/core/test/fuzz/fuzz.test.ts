import { describe, expect, test } from "bun:test";

import { COUNTEREXAMPLES } from "./counterexamples";
import { runHarness } from "./harness";
import { checkInput, checkLeaks } from "./oracle";
import { secretFileAt } from "./secret-lines";

const SEED = 20_261_225;
const INPUTS = 400;
const SECRET_FILES = 1500;
const TIMEOUT_MS = 120_000;

describe("every file keeps the invariants of a scan", () => {
  test.each(COUNTEREXAMPLES)("once %s", (_fault, input) => {
    expect([...checkInput(input), ...checkLeaks(input, "saved")]).toEqual([]);
  });

  test(
    `${INPUTS} mutants of the seed files`,
    () => {
      const { found, inputs } = runHarness({
        budgetMs: TIMEOUT_MS,
        maxInputs: INPUTS,
        seed: SEED,
      });

      expect(found).toEqual([]);
      expect(inputs).toBe(INPUTS);
    },
    TIMEOUT_MS
  );

  test(
    "no output prints a secret, however its line is written",
    () => {
      const leaks = Array.from({ length: SECRET_FILES }, (_, index) => {
        const { input, spelling } = secretFileAt(SEED, index);

        return checkLeaks(input, spelling);
      }).flat();

      expect(leaks).toEqual([]);
    },
    TIMEOUT_MS
  );

  test("the search finds a fault and shrinks its input", () => {
    const { found } = runHarness({
      budgetMs: TIMEOUT_MS,
      inspect: ({ content }) =>
        /^USER .*\n(?:.*\n)*RUN /mu.test(content)
          ? [{ detail: "a RUN behind a USER", signature: "planted" }]
          : [],
      maxInputs: 200,
      seed: SEED,
    });

    expect(found.map(({ input }) => input.content)).toEqual(["USER \nRUN "]);
  });
});

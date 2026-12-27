import { describe, expect, test } from "bun:test";

import { COUNTEREXAMPLES } from "./counterexamples";
import { runHarness } from "./harness";
import { checkInput } from "./oracle";

const SEED = 20_261_225;
const INPUTS = 400;
const TIMEOUT_MS = 120_000;

describe("every file keeps the invariants of a scan", () => {
  test.each(COUNTEREXAMPLES)("once %s", (_fault, input) => {
    expect(checkInput(input)).toEqual([]);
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

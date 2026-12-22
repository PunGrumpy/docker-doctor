import { describe, expect, test } from "bun:test";

import { redactSecrets } from "../src/rules/redact-secrets";

// The flag pattern started again at each `--` inside one long word and read
// the rest of the word every time.
const REPEATS = 40_000;
const TIME_LIMIT_MS = 1000;

describe("redactSecrets on a long word of dashes", () => {
  test.each(["--a", "--a-b", "a--b_", "---a"])(
    "reads %j 40,000 times in linear time and masks the flag after it",
    (unit) => {
      const word = unit.repeat(REPEATS);
      const start = performance.now();
      const masked = redactSecrets(`RUN ${word} --password fakevalue1`);

      expect(performance.now() - start).toBeLessThan(TIME_LIMIT_MS);
      expect(masked).toBe(`RUN ${word} --password ***`);
    }
  );
});

import { describe, expect, test } from "bun:test";

import { redactSecrets } from "../src/rules/redact-secrets";

// A flag pattern that can start inside a word reads the rest of the word at
// every dash.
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

describe("redactSecrets on a long word of user flags", () => {
  test.each([
    ["-u=", ""],
    ["--user=", ""],
    ["-u=a:b=", "-u=***"],
  ])("reads %j 40,000 times in linear time", (unit, masked) => {
    const word = unit.repeat(REPEATS);
    const start = performance.now();
    const shown = redactSecrets(`RUN curl ${word}`);

    expect(performance.now() - start).toBeLessThan(TIME_LIMIT_MS);
    expect(shown).toBe(`RUN curl ${masked || word}`);
  });

  test("masks the credential of each flag", () => {
    expect(
      redactSecrets(
        "curl -u=me:fakevalue1 --proxy-user me:fakevalue1 -u 'me:fakevalue1'"
      )
    ).toBe("curl -u=*** --proxy-user *** -u ***");
  });
});

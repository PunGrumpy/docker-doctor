import { describe, expect, test } from "bun:test";

import { redactSecrets } from "../src/rules/redact-secrets";
import { cpuMilliseconds } from "./cpu-time";

// A flag pattern that can start inside a word reads the rest of the word at
// every dash.
const REPEATS = 40_000;
const TIME_LIMIT_MS = 1000;

describe("redactSecrets on a long word of dashes", () => {
  test.each(["--a", "--a-b", "a--b_", "---a"])(
    "reads %j 40,000 times in linear time and masks the flag after it",
    (unit) => {
      const word = unit.repeat(REPEATS);

      const milliseconds = cpuMilliseconds(() => {
        expect(redactSecrets(`RUN ${word} --password fakevalue1`)).toBe(
          `RUN ${word} --password ***`
        );
      });

      expect(milliseconds).toBeLessThan(TIME_LIMIT_MS);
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

    const milliseconds = cpuMilliseconds(() => {
      expect(redactSecrets(`RUN curl ${word}`)).toBe(
        `RUN curl ${masked || word}`
      );
    });

    expect(milliseconds).toBeLessThan(TIME_LIMIT_MS);
  });

  test("masks the credential of each flag", () => {
    expect(
      redactSecrets(
        "curl -u=me:fakevalue1 --proxy-user me:fakevalue1 -u 'me:fakevalue1'"
      )
    ).toBe("curl -u=*** --proxy-user *** -u ***");
  });
});

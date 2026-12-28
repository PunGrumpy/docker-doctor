import { expect, test } from "bun:test";

import { TerminalMode } from "../src/terminal-mode";

test("a terminal that is not set back at the first try gets a second one", () => {
  const calls: string[] = [];
  let failures = 1;

  const mode = new TerminalMode(
    () => {
      calls.push("raw");
    },
    (args) => {
      calls.push(args.join(" "));

      if (args.includes("found")) {
        failures -= 1;

        return failures < 0 ? "" : null;
      }

      return "found\n";
    },
    true
  );

  mode.hold();
  calls.length = 0;
  mode.release();

  expect(calls).toEqual(["found", "found"]);
});

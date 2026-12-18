import { describe, expect, test } from "bun:test";

import { parseDotEnv } from "../src/parsers/dotenv";

const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;

// Each expectation matches what `docker compose config` (v5.6.0) resolves
// `${KEY}` to with the same `.env`.
describe("a .env file as Compose reads it", () => {
  test("reads plain, exported, quoted and YAML-style lines", () => {
    const values = parseDotEnv(
      lines(
        "# a comment",
        "NGINX_TAG=1.27-alpine",
        "export B=0.0.0.0",
        "EMPTY=",
        "SQ='single $X quoted'",
        String.raw`DQ="double\tq"`,
        "INL=plain # trailing comment",
        "YAMLY: yamlstyle",
        "  SPACED  =  padded value  "
      )
    );

    expect(Object.fromEntries(values)).toEqual({
      B: "0.0.0.0",
      DQ: "double\tq",
      EMPTY: "",
      INL: "plain",
      NGINX_TAG: "1.27-alpine",
      SPACED: "padded value",
      SQ: "single $X quoted",
      YAMLY: "yamlstyle",
    });
  });

  test("keeps a multi-line quoted value and counts on after it", () => {
    const values = parseDotEnv(lines('MULTI="one', 'two"', "AFTER=yes"));

    expect(values.get("MULTI")).toBe("one\ntwo");
    expect(values.get("AFTER")).toBe("yes");
  });

  test("the last assignment of a key wins", () => {
    expect(parseDotEnv(lines("TAG=1", "TAG=2")).get("TAG")).toBe("2");
  });

  test.each([
    ["an unquoted value that interpolates", "TAG=$OTHER"],
    ["a double-quoted value that interpolates", `TAG="\${OTHER:-x}"`],
    ["a key Compose takes from the environment", "TAG"],
  ])("leaves out %s, which depends on the caller's shell", (_, row) => {
    expect(parseDotEnv(lines("TAG=1", row)).has("TAG")).toBe(false);
  });

  test("a malformed file fails without quoting the line", () => {
    expect(() => parseDotEnv(lines("OK=1", "not-a-real-value here=x"))).toThrow(
      "line 2: key cannot contain a space"
    );
    expect(() => parseDotEnv(lines("OK=1", "TOKEN='not-a-real-value"))).toThrow(
      "line 2: unterminated quoted value"
    );
    expect(() => parseDotEnv(lines("not-a-real-value!=x"))).toThrow(
      /^line 1: unexpected character in a key$/u
    );
  });
});

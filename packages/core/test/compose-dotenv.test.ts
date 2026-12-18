import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { parseDotEnv } from "../src/parsers/dotenv";
import { interpolateDotEnv } from "../src/runners/compose-dotenv";
import type { ComposeSource } from "../src/runners/compose-runner";
import { runComposeFiles } from "../src/runners/compose-runner";
import type { Diagnostic } from "../src/types/index";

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

const ENV = new Map([
  ["B", "0.0.0.0"],
  ["EMPTY", ""],
  ["NGINX_TAG", "1.27-alpine"],
  ["SQ", "single $X quoted"],
]);

// Each pair matches `docker compose config` (v5.6.0) with that `.env`. The
// result keeps `$$` for a literal `$`, as a Compose file writes it.
describe("interpolating a Compose value with a .env file", () => {
  test.each([
    [`nginx:\${NGINX_TAG:-latest}`, "nginx:1.27-alpine"],
    ["$NGINX_TAG/x", "1.27-alpine/x"],
    [`\${NGINX_TAG}`, "1.27-alpine"],
    [`\${NGINX_TAG:?required}`, "1.27-alpine"],
    [`\${NGINX_TAG?required}`, "1.27-alpine"],
    [`\${NGINX_TAG-x}`, "1.27-alpine"],
    [`\${NGINX_TAG:+set}`, "set"],
    [`\${NGINX_TAG+set}`, "set"],
    [`\${EMPTY:-dflt}`, "dflt"],
    [`\${EMPTY-dflt}`, ""],
    [`\${EMPTY:+set}`, ""],
    [`\${SQ}`, "single $$X quoted"],
    ["$$NGINX_TAG", "$$NGINX_TAG"],
    [`$\${NGINX_TAG}`, `$\${NGINX_TAG}`],
    [`$$\${NGINX_TAG}`, "$$1.27-alpine"],
    [`\${UNSET:-\${NGINX_TAG:+x}}`, `\${UNSET:-x}`],
    [`\${UNSET:-fallback}`, `\${UNSET:-fallback}`],
    ["$UNSET", "$UNSET"],
    [`\${UNSET:-\${NGINX_TAG}}`, `\${UNSET:-1.27-alpine}`],
    [`\${EMPTY:?required}`, `\${EMPTY:?required}`],
    [`\${B:-127.0.0.1}:11434:11434`, "0.0.0.0:11434:11434"],
  ])("%s reads as %s", (value, expected) => {
    expect(interpolateDotEnv(value, ENV)).toBe(expected);
  });
});

const source = (
  content: string,
  dotenv?: ReadonlyMap<string, string>
): ComposeSource => ({
  compose: readComposeFile(content, "compose.yaml"),
  dotenv,
  file: "compose.yaml",
  locate: createComposeLocator(content),
});

const scan = (content: string, dotenv?: ReadonlyMap<string, string>) =>
  runComposeFiles([source(content, dotenv)]).get("compose.yaml") ?? [];

const rulesOf = (diagnostics: readonly Diagnostic[]): string[] =>
  diagnostics.map((d) => `${d.rule.replace("docker-doctor/", "")}:${d.line}`);

const service = (...settings: string[]): string =>
  lines(
    "services:",
    "  app:",
    "    restart: unless-stopped",
    "    mem_limit: 256m",
    ...settings.map((setting) => `    ${setting}`)
  );

describe("the Compose rules with a .env file beside the file", () => {
  test("an image tag the .env sets is pinned", () => {
    const content = service(`image: nginx:\${NGINX_TAG:-latest}`);

    expect(rulesOf(scan(content))).toEqual(["pin-service-image:5"]);
    expect(rulesOf(scan(content, ENV))).toEqual([]);
  });

  test("a host address the .env sets to every interface is exposed", () => {
    const content = service(
      "image: ollama/ollama:0.6.2",
      `ports: ["\${B:-127.0.0.1}:11434:11434"]`
    );

    expect(rulesOf(scan(content))).toEqual([]);
    expect(rulesOf(scan(content, ENV))).toEqual([
      "no-exposed-unauthenticated-service:6",
    ]);
  });

  test("a variable the .env does not set keeps its default", () => {
    const content = service(`image: nginx:\${OTHER_TAG:-latest}`);

    expect(scan(content, ENV)).toEqual(scan(content));
  });

  test("a required variable the .env sets resolves", () => {
    const content = service(`image: nginx:\${TAG:?set TAG}`);

    expect(rulesOf(scan(content))).toEqual([]);
    expect(rulesOf(scan(content, new Map([["TAG", "latest"]])))).toEqual([
      "pin-service-image:5",
    ]);
  });

  test("an escaped dollar names no variable", () => {
    const content = service("image: nginx:$$NGINX_TAG");

    expect(scan(content, ENV)).toEqual(scan(content));
  });
});

// A `.env` file holds secrets. Rules see its values, but no finding may
// quote one.
describe("the values of a .env file", () => {
  const SECRET = "not-a-real-value";

  test("a reference to a secret in it is not a literal secret", () => {
    const content = service(
      "image: postgres:17.2",
      "environment:",
      `  DB_PASSWORD: "\${DB_PASSWORD}"`,
      "build:",
      "  context: .",
      "  args: [DB_PASSWORD=$DB_PASSWORD]"
    );

    const findings = scan(content, new Map([["DB_PASSWORD", SECRET]]));

    expect(findings).toEqual(scan(content));
    expect(JSON.stringify(findings)).not.toContain(SECRET);
  });

  test("a value a finding would quote is shown as its variable", () => {
    const findings = scan(
      service(`image: \${IMAGE}`, "cap_add: [$CAPS]"),
      new Map([
        ["CAPS", "ALL"],
        ["IMAGE", `registry.example/${SECRET}`],
      ])
    );

    const messages = findings.map((d) => d.message).join("\n");

    expect(rulesOf(findings)).toEqual([
      "pin-service-image:5",
      "no-privileged-service:6",
    ]);
    expect(JSON.stringify(findings)).not.toContain(SECRET);
    expect(messages).toContain(`image '\${IMAGE}' does not specify a tag`);
    expect(messages).toContain(`cap_add '\${CAPS}'`);
  });
});

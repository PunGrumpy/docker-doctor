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
import { cpuNow, leastCpuMilliseconds } from "./cpu-time";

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

  test.each([
    [String.raw`"a\cb"`, String.raw`a\cb`],
    [String.raw`"a\01b"`, String.raw`a\1b`],
    [String.raw`"a\0b"`, String.raw`a\b`],
    [String.raw`"a\0777b"`, String.raw`a\777b`],
    [String.raw`"a\0999b"`, String.raw`a\999b`],
    [String.raw`"a\0101b"`, "aAb"],
    [String.raw`"a\nb"`, "a\nb"],
    [String.raw`"a\\b"`, String.raw`a\b`],
    [String.raw`"a\qb"`, String.raw`a\qb`],
    [String.raw`'a\qb'`, String.raw`a\qb`],
    [String.raw`"a\$b"`, "a$b"],
    ['"a$$b"', "a$b"],
    ["a$$b", "a$b"],
    ["a$1", "a$1"],
    ["a$", "a$"],
  ])("reads K=%s as %j", (written, expected) => {
    expect(parseDotEnv(lines(`K=${written}`)).get("K")).toBe(expected);
  });

  test.each([
    ["a line with no key", lines("=1", "A=x", "B=y")],
    ["a bare export line", lines("A=x", "export", "B=y")],
  ])("skips %s and reads the rest", (_, content) => {
    expect(Object.fromEntries(parseDotEnv(content))).toEqual({
      A: "x",
      B: "y",
    });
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
// result keeps `$$` for a literal `$`, as a Compose file writes it. An empty
// result is written `${NAME:-}`, which reads as the same empty text.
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
    [`\${EMPTY-dflt}`, `\${EMPTY:-}`],
    [`\${EMPTY:+set}`, `\${EMPTY:-}`],
    ["$EMPTY", `\${EMPTY:-}`],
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

describe("a value Compose would reject or read as no reference", () => {
  test("an empty tag from the .env is still no reference", () => {
    const content = service(`image: nginx:\${TAG:-}`);

    expect(rulesOf(scan(content, new Map([["TAG", ""]])))).toEqual(
      rulesOf(scan(content))
    );
  });

  test("a value that is not a boolean keeps the default's finding", () => {
    const content = service("image: nginx:1.27", `privileged: \${PRIV:-true}`);

    expect(rulesOf(scan(content))).toEqual(["no-privileged-service:6"]);
    expect(rulesOf(scan(content, new Map([["PRIV", "1"]])))).toEqual([
      "no-privileged-service:6",
    ]);
    expect(rulesOf(scan(content, new Map([["PRIV", "false"]])))).toEqual([]);
  });
});

const findingsText = (content: string, env: Map<string, string>): string =>
  JSON.stringify(scan(content, env));

// A `.env` file holds secrets. A variable whose name or value looks secret
// is left as written, so no rule can quote its value in any form.
describe("the secret values of a .env file", () => {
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

  test.each([
    [
      "a bind mount the rule splits",
      `volumes: ["\${DB_PASSWORD}"]`,
      `/etc/${SECRET}:/mnt:rw`,
    ],
    [
      "a value with a dollar",
      `volumes: ["/etc/\${DB_PASSWORD}:/mnt"]`,
      `${SECRET}$1`,
    ],
    [
      "a Windows path",
      `volumes: ["\${DB_PASSWORD}:/mnt"]`,
      `C:\\${SECRET}\\data`,
    ],
    [
      "a short value inside a word",
      `image: registry.example/app\${DB_PASSWORD}svc:latest`,
      "sec123",
    ],
    ["a padded value", `cap_add: ["\${DB_PASSWORD}"]`, "  SYS_ADMIN  "],
  ])(
    "a secret-named variable in %s is not substituted",
    (_, setting, value) => {
      const content = setting.startsWith("image:")
        ? service(setting)
        : service("image: nginx:1.27", setting);

      const text = findingsText(content, new Map([["DB_PASSWORD", value]]));

      expect(text).toBe(JSON.stringify(scan(content)));
      expect(text).not.toContain(value.trim());
    }
  );

  test.each([
    ["a URL with a password", `postgres://u:pass@${SECRET}.internal/db`],
    ["a provider token", `ghp_${"a1".repeat(18)}`],
    ["a URL with a query", `https://${SECRET}.internal/hook?token=${SECRET}`],
  ])("a variable whose value is %s is not substituted", (_, value) => {
    const content = service("image: nginx:1.27", `models: ["\${URL}"]`);
    const text = findingsText(content, new Map([["URL", value]]));

    expect(text).toBe(JSON.stringify(scan(content)));
    expect(text).not.toContain(value);
    expect(text).not.toContain(`${SECRET}.internal`);
  });

  test.each(["Pwd=·;Server=db", "API_TOKEN= ·"])(
    "an image that is %s is found and hidden",
    (text) => {
      const content = service(`image: \${V}`);
      const env = new Map([["V", text.replace("·", "not-a-real")]]);

      expect(rulesOf(scan(content, env))).toContain("pin-service-image:5");
      expect(findingsText(content, env)).not.toContain("not-a-real");
    }
  );

  test.each([
    "API_TOKEN=·",
    "API_TOKEN=,·",
    "host=db password=://· dbname=a",
    `{"user":"a","password":"://·"}`,
    "Authorization: Bearer ·",
    "https://a:·@db",
    "https://db.internal/a?·",
    ["-----BEGIN ", "PRIVATE KEY-----", "notareal", "1 ·"].join(""),
  ])("an image that is %s reads as an unknown one", (text) => {
    const content = service(`image: \${V}`);
    const env = new Map([["V", text.replace("·", "not-a-real")]]);

    expect(scan(content, env)).toEqual(scan(content));
  });

  test("a value that is not secret is substituted and may be quoted", () => {
    const findings = scan(
      service(`image: nginx:\${TAG}`),
      new Map([["TAG", "latest"]])
    );

    expect(findings.map((d) => d.message).join("\n")).toContain(
      "image 'nginx:latest' uses the mutable 'latest' tag"
    );
  });
});

const FAKE = "not-a-real";

// Each pair is a name and its value as the `.env` file writes it.
const SECRET_NAMED_ROWS = [
  ["DB_PASSWORD", "'$not-a-real-value'"],
  ["DB_PASSWORD", "$$not-a-real-value"],
  ["DB_PASSWORD", String.raw`"\$not-a-real-value"`],
  ["DB_PASSWORD", "'$2b$10$not-a-real-bcrypt'"],
  ["DB_PASSWORD", `'"$not-a-real-value"'`],
  ["API_TOKEN", "https://not-a-real-secret-url.example/hook/not-a-real-token"],
  [
    "API_TOKEN",
    "https://not-a-real-host.example/secret-path?token=not-a-real-value",
  ],
  ["DB_PASSWORD", ""],
] as const;

const SECRET_NAMED_SETTINGS = [
  (name: string) => `volumes: ["/etc/\${${name}}:/mnt"]`,
  (name: string) => `models: ["\${${name}}"]`,
];

// The name alone decides: the value of a secret-named variable can look like
// anything, a reference or a plain URL included.
describe("the secret names of a .env file", () => {
  test.each(
    SECRET_NAMED_ROWS.flatMap(([name, written]) =>
      SECRET_NAMED_SETTINGS.map((setting) => [name, written, setting] as const)
    )
  )("%s=%s is not substituted in case %#", (name, written, setting) => {
    const env = parseDotEnv(lines(`${name}=${written}`));
    const content = service("image: nginx:1.27", setting(name));
    const text = findingsText(content, env);

    expect(env.has(name)).toBe(true);
    expect(text).not.toContain(FAKE);
    expect(text).toBe(JSON.stringify(scan(content)));
  });
});

describe("messages with a .env file", () => {
  test.each([
    [
      "values used only in environment",
      new Map([
        ["X", "a"],
        ["Y", "service"],
        ["STAGE", "latest"],
        ["WORD", "tag"],
      ]),
    ],
  ])("are the same as without %s", (_, env) => {
    const content = service(
      "image: nginx:latest",
      "privileged: true",
      "environment:",
      `  A: "\${X} \${Y}"`,
      `  B: "\${STAGE} \${WORD}"`
    );

    expect(scan(content, env)).toEqual(scan(content));
  });

  test("a substituted value reads as the same value written", () => {
    expect(
      scan(
        service("image: nginx:1.27", `pid: \${NS}`),
        new Map([["NS", "host"]])
      )
    ).toEqual(scan(service("image: nginx:1.27", "pid: host")));
  });
});

const ADVERSARIAL_LENGTH = 200_000;
const TIME_LIMIT_MS = 50;
const SCAN_TIME_LIMIT_MS = 1000;

describe("interpolating a long value with a .env file", () => {
  test.each(["A", "UNSET"])(
    "finishes 200,000 characters of defaults nested in %s within 50 ms",
    (name) => {
      const open = `\${${name}:-`;
      const nesting = Math.floor(ADVERSARIAL_LENGTH / (open.length + 1));
      const text = `${open.repeat(nesting)}${"}".repeat(nesting)}`;

      const elapsed = leastCpuMilliseconds(() => {
        interpolateDotEnv(text, new Map([["A", "x"]]));
      }, TIME_LIMIT_MS);

      expect(elapsed).toBeLessThan(TIME_LIMIT_MS);
    }
  );

  test.each([100, 1000])(
    "a value of a million characters used %i times in one string is not substituted",
    (uses) => {
      const content = service(
        "image: nginx:1.27",
        `volumes: ["/etc/${"$BIG".repeat(uses)}:/mnt"]`
      );

      const env = new Map([["BIG", "a".repeat(1_000_000)]]);
      const start = cpuNow();
      const findings = scan(content, env);

      expect(cpuNow() - start).toBeLessThan(SCAN_TIME_LIMIT_MS);
      expect(findings).toEqual(scan(content));
    }
  );

  test("one string stops growing and keeps the rest as written", () => {
    const text = "$TAG".repeat(1000);
    let result = "";

    const elapsed = leastCpuMilliseconds(() => {
      result = interpolateDotEnv(text, new Map([["TAG", "a".repeat(4000)]]));
    }, TIME_LIMIT_MS);

    expect(elapsed).toBeLessThan(TIME_LIMIT_MS);
    expect(result.length).toBeLessThan(text.length + 70_000);
    expect(result.endsWith("$TAG")).toBe(true);
  });

  test("an empty value after the limit also stays as written", () => {
    const result = interpolateDotEnv(
      `${"$TAG".repeat(17)}\${EMPTY}`,
      new Map([
        ["EMPTY", ""],
        ["TAG", "a".repeat(4096)],
      ])
    );

    expect(result.endsWith(`$TAG\${EMPTY}`)).toBe(true);
  });
});

describe("reading a long .env file", () => {
  test.each([
    [
      "200,000 comment lines",
      "# not-a-real-value\n".repeat(ADVERSARIAL_LENGTH),
    ],
    ["200,000 blank lines", "\n".repeat(ADVERSARIAL_LENGTH)],
    [
      "50,000 keys",
      Array.from(
        { length: ADVERSARIAL_LENGTH / 4 },
        (_, i) => `K${i} = v`
      ).join("\n"),
    ],
  ])("reads %s within a second", (_, content) => {
    const start = cpuNow();

    parseDotEnv(`${content}\nLAST=1\n`);

    expect(cpuNow() - start).toBeLessThan(SCAN_TIME_LIMIT_MS);
  });
});

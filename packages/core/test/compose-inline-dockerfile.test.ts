import { describe, expect, spyOn, test } from "bun:test";

import { parseDotEnv } from "../src/index";
import { readComposeIgnores } from "../src/parsers/compose-ignores";
import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { parseDockerfileDirectives } from "../src/parsers/dockerfile-directives";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { allDockerfileRules } from "../src/rules/index";
import { applyIgnores } from "../src/runners/apply-ignores";
import {
  runComposeFiles,
  runComposeRules,
} from "../src/runners/compose-runner";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import { fingerprintDiagnostics } from "../src/runners/fingerprint";
import type { Diagnostic, RuleSeverity } from "../src/types/index";

const FILE = "compose.yaml";
const DOCKERFILE_RULES = new Set(allDockerfileRules.map(({ key }) => key));

interface Options {
  env?: string;
  projectFiles?: string[];
  rulesConfig?: Record<string, RuleSeverity>;
}

const findings = (
  files: Record<string, string>,
  { env, projectFiles, rulesConfig }: Options = {}
): Diagnostic[] =>
  [
    ...runComposeFiles(
      Object.entries(files).map(([file, yaml]) => ({
        compose: readComposeFile(yaml, file),
        dotenv: env === undefined ? undefined : parseDotEnv(env),
        file,
        locate: createComposeLocator(yaml),
      })),
      { projectFiles, rulesConfig }
    ).values(),
  ]
    .flat()
    .filter(({ rule }) => DOCKERFILE_RULES.has(rule));

const short = ({ line, rule }: Diagnostic): string =>
  `${rule.slice("docker-doctor/".length)}:${line}`;

const scan = (yaml: string, options?: Options): string[] =>
  findings({ [FILE]: yaml }, options)
    .map(short)
    .toSorted();

const indent = (text: string, by: number): string =>
  text
    .split("\n")
    .map((line) => (line === "" ? "" : `${" ".repeat(by)}${line}`))
    .join("\n");

const KEY_LINE = 4;

const service = (text: string, settings = ""): string =>
  `services:
  web:
    build:
      dockerfile_inline: |
${indent(text, 8)}
${settings}`;

const SECRET = "hunter2-x7Kq9";

const DOCKERFILES: [name: string, text: string][] = [
  ["a root user", "FROM alpine:3.21\nUSER root"],
  ["no user", "FROM alpine:3.21\nRUN true"],
  ["a moving base", "FROM node:latest\nUSER node"],
  ["a remote ADD", "FROM a:1\nADD https://example.com/a.tgz /a/\nUSER 1000"],
  ["an own frontend", "# syntax=acme/frontend:1\nFROM a:1\nUSER 1000"],
  ["an open RUN", "FROM a:1\nRUN --security=insecure ./b\nUSER 1000"],
  ["a secret", `FROM a:1\nENV DB_PASSWORD=${SECRET}\nUSER 1000`],
  ["a trigger", `FROM a:1\nONBUILD ENV DB_PASSWORD=${SECRET}\nUSER 1000`],
  [
    "blank lines, a comment and a heredoc",
    "\n# base\n\nFROM debian:12\n\nRUN <<EOF\napt-get update\napt-get install -y curl\nEOF\n\nUSER 0",
  ],
  [
    "many RUN lines, which a message counts",
    "FROM a:1\nCOPY . .\nRUN a\nRUN b\nRUN c\nRUN d\nRUN npm install\nUSER 1000",
  ],
  ["another escape character", "# escape=`\nFROM a:1\nRUN a `\n  b\nUSER 0"],
];

describe.each(DOCKERFILES)("dockerfile_inline with %s", (_, text) => {
  const alone = runDockerfileRules(
    parseDockerfile(text),
    "Dockerfile",
    ["Dockerfile", ".dockerignore"],
    undefined,
    undefined,
    parseDockerfileDirectives(text)
  );

  test("has the findings of the same Dockerfile, at their own lines", () => {
    expect(alone.length).toBeGreaterThan(0);
    expect(scan(service(text))).toEqual(
      alone
        .map((diag) => short({ ...diag, line: (diag.line ?? 0) + KEY_LINE }))
        .toSorted()
    );
  });

  test.each([
    ["double quotes", JSON.stringify(text)],
    ["a folded block", `>\n${indent(text.replaceAll("\n", "\n\n"), 8)}`],
  ])("has them at the key when it is written in %s", (style, value) => {
    // Two line breaks in a folded block are one, unless a line is empty.
    if (style === "a folded block" && text.includes("\n\n")) {
      return;
    }

    const yaml = `services:\n  web:\n    build:\n      dockerfile_inline: ${value}\n`;

    expect(new Set(scan(yaml))).toEqual(
      new Set(alone.map((diag) => short({ ...diag, line: KEY_LINE })))
    );
  });
});

describe("the rules of dockerfile_inline", () => {
  const text = "FROM alpine:3.21\nUSER root";

  test("run on a file that is judged alone", () => {
    const yaml = service("FROM node:latest");

    const inline = runComposeRules(
      readComposeFile(yaml, FILE).document,
      FILE,
      undefined,
      undefined,
      createComposeLocator(yaml)
    ).filter(({ rule }) => rule === "docker-doctor/pin-image-version");

    expect(inline.map(({ line }) => line)).toEqual([5]);
  });

  test("take their severity from the config", () => {
    const rule = "docker-doctor/no-root-user";
    const yaml = { [FILE]: service(text) };

    expect(
      findings(yaml, { rulesConfig: { [rule]: "off" } }).some(
        (diag) => diag.rule === rule
      )
    ).toBe(false);
    expect(
      findings(yaml, { rulesConfig: { [rule]: "error" } }).find(
        (diag) => diag.rule === rule
      )
    ).toMatchObject({ category: "Security", file: FILE, severity: "error" });
  });

  test("quote the lines of the Compose file", () => {
    const runs = "FROM a:1\nUSER 1000\nRUN a\nRUN b\nRUN c\nRUN d";

    const { message } =
      findings({ [FILE]: service(runs) }).find(
        ({ rule }) => rule === "docker-doctor/minimize-layers"
      ) ?? {};

    expect(message).toContain("at line 7");
  });

  test("look for a .dockerignore only when they know the files", () => {
    const copy = "FROM a:1\nCOPY . .\nUSER 1000";

    const isMissing = (settings: string, projectFiles?: string[]): boolean =>
      scan(service(copy, settings), { projectFiles }).includes(
        "use-dockerignore:5"
      );

    expect(isMissing("")).toBe(false);
    expect(isMissing("", [FILE])).toBe(true);
    expect(isMissing("", [FILE, ".dockerignore"])).toBe(false);

    const api = "      context: ./api\n";

    expect(isMissing(api, [FILE])).toBe(true);
    expect(isMissing(api, [FILE, "api/.dockerignore"])).toBe(false);
    expect(isMissing("      context: https://a.test/b.git\n", [FILE])).toBe(
      false
    );
  });

  test("judge the image of a job too", () => {
    expect(scan(service(text).replace("services:", "jobs:"))).toContain(
      "no-root-user:6"
    );
  });

  test.each([
    `dockerfile_inline: ""`,
    "dockerfile_inline:",
    `dockerfile_inline: \${DOCKERFILE}`,
    "dockerfile: Dockerfile",
  ])("find nothing in %p", (setting) => {
    expect(scan(`services:\n  web:\n    build:\n      ${setting}\n`)).toEqual(
      []
    );
  });
});

describe("the healthcheck of a service that builds inline text", () => {
  const text = `FROM a:1\nUSER 1000\nCMD ["a"]`;
  const FOUND = ["require-healthcheck:5"];

  const found = (settings: string): string[] =>
    scan(service(text, settings)).filter((entry) =>
      entry.startsWith("require-healthcheck")
    );

  test.each([
    `    healthcheck: { test: ["CMD", "a"] }\n`,
    `    healthcheck: { test: ["CMD", "a", ""] }\n`,
    "    healthcheck:\n      test: curl -f http://localhost\n",
  ])("stands in for one in the text: %p", (settings) => {
    expect(found(settings)).toEqual([]);
  });

  test.each([
    "",
    "    healthcheck:\n",
    "    healthcheck:\n      test:\n",
    "    healthcheck: { interval: 5s }\n",
    `    healthcheck: { test: ["NONE"] }\n`,
    `    healthcheck: { disable: true, test: ["CMD", "a"] }\n`,
    "    healthcheck: { test: [] }\n",
    `    healthcheck: { test: "" }\n`,
    `    healthcheck: { test: ["CMD-SHELL", " "] }\n`,
    `    healthcheck: { test: ["\${X:-NONE}"] }\n`,
    `    healthcheck: { test: ["\${X:-\${Y:-NONE}}", "a"] }\n`,
    `    healthcheck: { disable: "\${X:-true}", test: ["CMD", "a"] }\n`,
  ])("does not with %p", (settings) => {
    expect(found(settings)).toEqual(FOUND);
  });

  test.each([
    `    healthcheck: { test: ["\${X:-CMD}", "a"] }\n`,
    `    healthcheck: { test: "\${CHECK}" }\n`,
    // Compose runs this one as a shell command of that name.
    "    healthcheck: { test: NONE }\n",
    `    healthcheck: { disable: false, test: ["CMD", "a"] }\n`,
  ])("does with %p", (settings) => {
    expect(found(settings)).toEqual([]);
  });

  test("follows the .env file", () => {
    const written = service(
      text,
      `    healthcheck: { test: ["\${X:-CMD}", "a"] }\n`
    );

    expect(
      scan(written, { env: "X=NONE" }).filter((entry) =>
        entry.startsWith("require-healthcheck")
      )
    ).toEqual(FOUND);
  });

  // The file with the other service is not read, but what a service sets itself
  // replaces what it inherits.
  test.each([
    ["", FOUND],
    ["    healthcheck: { interval: 5s }\n", FOUND],
    ["    healthcheck: { disable: true }\n", FOUND],
    [`    healthcheck: { disable: true, test: ["CMD", "a"] }\n`, FOUND],
    [`    healthcheck: { test: ["NONE"] }\n`, FOUND],
    ["    healthcheck: { test: [] }\n", FOUND],
    [`    healthcheck: { test: ["CMD", "a"] }\n`, []],
  ])("with a parent in another file and %p", (settings, expected) => {
    expect(
      found(`    extends: { file: common.yaml, service: base }\n${settings}`)
    ).toEqual(expected);
  });

  test.each([
    [`{ test: ["CMD", "a"] }`, "{ interval: 5s }", []],
    [`{ test: ["CMD", "a"] }`, "{ disable: true }", FOUND],
    [`{ test: ["CMD", "a"] }`, `{ test: ["NONE"] }`, FOUND],
    [`{ test: ["CMD", "a"] }`, "{ test: [] }", FOUND],
    ["{ disable: true }", `{ test: ["CMD", "a"] }`, FOUND],
    [`{ test: ["NONE"] }`, `{ test: ["CMD", "a"] }`, []],
  ])(
    "with %p in what it extends or overrides and %p",
    (first, last, expected) => {
      const child = service(
        text,
        `    extends: base\n    healthcheck: ${last}\n`
      );

      const extending = `${child}  base:
    image: a:1
    healthcheck: ${first}
`;

      expect(
        scan(extending).filter((entry) =>
          entry.startsWith("require-healthcheck")
        )
      ).toEqual(expected);

      expect(
        findings({
          "compose.override.yaml": `services:
  web:
    healthcheck: ${last}
`,
          [FILE]: service(text, `    healthcheck: ${first}\n`),
        })
          .map(short)
          .filter((entry) => entry.startsWith("require-healthcheck"))
      ).toEqual(expected);
    }
  );

  // One text that two services share stands on one line, so it is judged there
  // once for each build that differs.
  test("counts for its own service when two share the text", () => {
    const shared = `services:
  web:
    build: &build
      dockerfile_inline: |
${indent(text, 8)}
    healthcheck: { test: ["CMD", "a"] }
  worker:
    build: *build
`;

    expect(
      scan(shared).filter((entry) => entry.startsWith("require-healthcheck"))
    ).toEqual(FOUND);
  });

  test("counts for its own service alone", () => {
    const [, ...second] = service(text).split("\n");

    const both = [
      service(text, `    healthcheck: { test: ["CMD", "a"] }`),
      second.join("\n").replace("web:", "worker:"),
    ].join("\n");

    expect(
      scan(both).filter((entry) => entry.startsWith("require-healthcheck"))
    ).toEqual(["require-healthcheck:12"]);
  });

  test("counts when an override adds it", () => {
    const override = `services:
  web:
    healthcheck:
      test: ["CMD", "a"]
`;

    expect(
      findings({ "compose.override.yaml": override, [FILE]: service(text) })
        .map(short)
        .filter((entry) => entry.startsWith("require-healthcheck"))
    ).toEqual([]);
  });
});

const only = (rules: string[], yaml: string, env?: string): string[] =>
  scan(yaml, { env }).filter((found) => rules.includes(found.split(":")[0]));

const JUDGED = [
  "no-root-user",
  "pin-image-version",
  "no-unsafe-build-features",
];

describe("Compose variables in dockerfile_inline", () => {
  test.each([
    ["a default", `FROM a:1\nUSER \${U:-root}`, ["no-root-user:6"]],
    [
      "a default without a colon",
      `FROM a:\${T-latest}\nUSER b`,
      ["pin-image-version:5"],
    ],
    [
      "a nested default",
      `FROM a:\${T:-\${V:-latest}}\nUSER b`,
      ["pin-image-version:5"],
    ],
    ["a good default", `FROM a:\${T:-1}\nUSER \${U:-node}`, []],
    ["no default", `FROM \${IMAGE}\nUSER \${U}`, []],
    ["no default and no braces", "FROM a:$TAG\nUSER $U", []],
    ["a required value", `FROM a:\${T:?set it}\nUSER \${U?}`, []],
    // The ARG of the same name is not what Compose fills in.
    ["the name of an ARG", `ARG T=latest\nFROM a:\${T}\nUSER b`, []],
    [
      "an ARG behind $$",
      `ARG T=latest\nFROM a:$\${T}\nUSER b`,
      ["pin-image-version:6"],
    ],
    [
      "a default behind $$",
      `FROM a:1\nARG U\nUSER $\${U:-root}`,
      ["no-root-user:7"],
    ],
    ["an unknown frontend", `# syntax=\${FRONTEND}\nFROM a:1\nUSER b`, []],
    ["an unknown instruction", `FROM a:1\n\${STEPS}\nUSER b`, []],
    [
      "an unknown word of a RUN",
      `FROM a:1\nRUN x \\\n  \${Y} \\\n  z\nUSER 0`,
      ["no-root-user:9"],
    ],
  ])("reads %s", (_, text, expected) => {
    expect(only(JUDGED, service(text))).toEqual(expected);
  });

  test("reads the values of the .env file", () => {
    const yaml = service(`FROM a:\${TAG:-1}\nUSER \${RUN_AS:-node}`);

    expect(only(JUDGED, yaml, "TAG=latest\nRUN_AS=0")).toEqual([
      "no-root-user:6",
      "pin-image-version:5",
    ]);
    expect(only(JUDGED, yaml, "TAG=2\nRUN_AS=web")).toEqual([]);
  });

  test("points at the text when a value changes the number of its lines", () => {
    expect(
      only(
        JUDGED,
        service(`FROM a:1\n\${STEPS:-}\nUSER 0`),
        `STEPS="RUN a\nRUN b"`
      )
    ).toEqual(["no-root-user:5"]);
  });
});

const withBuild = (text: string, settings: string): string[] =>
  only(JUDGED, service(text, settings));

const messagesWith = (args: string): string =>
  findings({
    [FILE]: service(
      "FROM a:1\nARG U=b\nARG KEY=x\nUSER $$U\nADD https://a.test/$$KEY /a",
      `      args: ${args}`
    ),
  })
    .map(({ message }) => message)
    .join("\n");

describe("the build around dockerfile_inline", () => {
  test.each([
    ["a mapping", "      args: { RUN_AS: root }"],
    ["a list", "      args: [RUN_AS=root]"],
    ["a number", "      args: { RUN_AS: 0 }"],
    ["a default", `      args: { RUN_AS: "\${WHO:-root}" }`],
  ])("passes an argument from %s", (_, args) => {
    const text = "FROM a:1\nARG RUN_AS=node\nUSER $$RUN_AS";

    expect(withBuild(text, "")).toEqual([]);
    expect(withBuild(text, args)).toEqual(["no-root-user:7"]);
  });

  test("takes a default that an argument replaces for no finding", () => {
    const text = `ARG T\nFROM node:$\${T:-latest}\nARG U=root\nUSER $$U`;

    expect(withBuild(text, "")).toHaveLength(2);
    expect(withBuild(text, "      args: { T: '22', U: node }")).toEqual([]);
    expect(withBuild(text, "      args: [T, U]")).toEqual([]);
    expect(withBuild(text, `      args: { T: "\${A}", U: "\${B}" }`)).toEqual(
      []
    );
  });

  test("names the service and hides a secret that an argument holds", () => {
    expect(messagesWith("{ U: root }")).toContain(
      "resolves to 'root' in the build of service 'web'"
    );
    expect(
      messagesWith("{ KEY: ghp_0123456789abcdefghijABCDEFGHIJ012345 }")
    ).not.toContain("ghp_");
  });

  test.each(["", "      target:", "      target: prod", `      target: \${T}`])(
    "ends at the last stage with the setting %p",
    (setting) => {
      const text = "FROM a:1\nUSER node\nFROM b:1 AS prod\nUSER root";

      expect(withBuild(text, setting)).toEqual(["no-root-user:8"]);
    }
  );

  test("ends at the target", () => {
    const text = "FROM a:1 AS Dev\nFROM b:latest AS prod\nUSER node";

    expect(withBuild(text, "")).toEqual(["pin-image-version:6"]);
    expect(withBuild(text, "      target: dev")).toEqual(["no-root-user:5"]);
    expect(withBuild(text, `      target: "\${STAGE:-prod}"`)).toEqual([
      "pin-image-version:6",
    ]);
  });

  test.each([
    ["1000", []],
    ['"1000:0"', []],
    [`"\${UID}"`, []],
    ["root", ["no-root-user:5", "no-root-user:6"]],
    ["0", ["no-root-user:5", "no-root-user:6"]],
    ['""', ["no-root-user:5"]],
  ])("runs the container as the user %s of the service", (user, expected) => {
    expect(withBuild("FROM a:1", `    user: ${user}`)).toEqual(expected);
  });
});

const withContexts = (text: string, contexts: string): string[] =>
  withBuild(text, `      additional_contexts: ${contexts}`);

describe("a named context of the build", () => {
  test.each([
    "{ base: service:base }",
    "[base=service:base]",
    "{ base: ../base }",
    `{ base: "\${BASE}" }`,
    "{ base: docker-image://gcr.io/distroless/static-debian12:nonroot }",
  ])("takes the place of the base image with %p", (contexts) => {
    for (const image of ["base", "base:latest", "docker.io/library/base"]) {
      expect(withContexts(`FROM ${image}`, contexts)).toEqual([]);
    }
  });

  test("brings the user of its own image", () => {
    expect(
      withContexts("FROM base", "{ base: docker-image://alpine:3.21 }")
    ).toEqual(["no-root-user:5"]);
  });

  test("changes no user that the Dockerfile sets", () => {
    expect(
      withContexts("FROM base\nUSER root", "{ base: service:base }")
    ).toEqual(["no-root-user:6"]);
  });

  test.each(["{ other: service:base }", "{ base:2: service:base }", "{}"])(
    "keeps the base image with %p",
    (contexts) => {
      expect(withContexts("FROM base", contexts)).toEqual([
        "no-root-user:5",
        "pin-image-version:5",
      ]);
    }
  );

  test("takes the place of the image of a COPY and a mount", () => {
    const text =
      "FROM a:1\nCOPY --from=tools:latest /a /a\nRUN --mount=from=tools:latest,target=/t ls\nUSER b";

    expect(withContexts(text, "{}")).toEqual([
      "pin-image-version:6",
      "pin-image-version:7",
    ]);
    expect(withContexts(text, "{ tools: service:tools }")).toEqual([]);
  });
});

const ROOT_TEXT = "FROM alpine:3.21\nUSER root";

const onOneLine = (...written: string[]): string =>
  `services: {${written
    .map(
      (text, index) =>
        `s${index}: {build: {dockerfile_inline: ${JSON.stringify(text)}}}`
    )
    .join(", ")}}\n`;

describe("a dockerfile_inline that several services build", () => {
  test.each([
    [
      "an alias of the text",
      `x-text: &text |
  FROM alpine:3.21
  USER root
services:
  a: { build: { dockerfile_inline: *text } }
  b: { build: { dockerfile_inline: *text } }
`,
      3,
    ],
    [
      "an alias of the quoted text",
      `x-text: &text "FROM alpine:3.21\\nUSER root"
services:
  a: { build: { dockerfile_inline: *text } }
  b: { build: { dockerfile_inline: *text } }
`,
      1,
    ],
    [
      "an alias of the build",
      `services:
  a:
    build: &build
      dockerfile_inline: |
        FROM alpine:3.21
        USER root
  b:
    build: *build
`,
      6,
    ],
    [
      "a merge key",
      `x-app: &app
  build:
    dockerfile_inline: |
      FROM alpine:3.21
      USER root
services:
  a:
    <<: *app
  b:
    <<: *app
`,
      5,
    ],
    [
      "extends",
      `services:
  a:
    build:
      dockerfile_inline: |
        FROM alpine:3.21
        USER root
  b:
    extends: a
    mem_limit: 1g
`,
      6,
    ],
  ])("has one finding through %s", (_, yaml, line) => {
    expect(only(JUDGED, yaml)).toEqual([`no-root-user:${line}`]);
  });

  test("has its own findings when another text stands on its line", () => {
    const texts = [
      "FROM alpine:3.20\nUSER app\n",
      "FROM ubuntu\nUSER root\nADD http://x.example/a.sh /a\n",
      "FROM debian\nUSER 0\n",
    ];

    const alone = texts.flatMap((text) => scan(onOneLine(text)));

    expect(scan(onOneLine(...texts))).toEqual(alone.toSorted());
    expect(scan(onOneLine(...texts.toReversed()))).toEqual(alone.toSorted());
    expect(alone).toContain("no-add-remote:1");
  });

  test("has one for each copy of the text", () => {
    const yaml = `${service(ROOT_TEXT)}${service(ROOT_TEXT)
      .replace("services:\n", "")
      .replace("web:", "api:")}`;

    expect(only(JUDGED, yaml)).toHaveLength(2);
  });

  test("has one for each argument that is wrong", () => {
    const yaml = `services:
  a:
    build: &build
      dockerfile_inline: |
        FROM a:1
        ARG U=node
        USER $$U
  b:
    build: { <<: *build, args: { U: "1000" } }
  c:
    build: { <<: *build, args: { U: root } }
  d:
    build: { <<: *build, args: { U: "0" } }
`;

    expect(only(JUDGED, yaml)).toEqual(["no-root-user:7"]);
  });
});

describe.each(["compose.override.yaml", "compose.prod.yaml"])(
  "a dockerfile_inline beside %s",
  (file) => {
    const pair = (base: string, override: string): string[] =>
      findings({ [FILE]: base, [file]: override }).flatMap((diag) =>
        diag.rule === "docker-doctor/no-root-user"
          ? [`${diag.file}:${diag.line}`]
          : []
      );

    test("is reported once, by the file that writes it", () => {
      const other = "services:\n  web:\n    restart: always\n";

      expect(pair(service(ROOT_TEXT), other)).toEqual([`${FILE}:6`]);
      expect(pair(other, service(ROOT_TEXT))).toEqual([`${file}:6`]);
    });
  }
);

test("the text that an override replaces is not built", () => {
  const found = findings({
    [FILE]: service(ROOT_TEXT),
    "compose.override.yaml": service("FROM alpine:3.21\nUSER 1000"),
  });

  expect(
    found.filter(({ rule }) => rule === "docker-doctor/no-root-user")
  ).toEqual([]);
});

describe("a dockerfile_inline that BuildKit refuses", () => {
  test.each([
    "FRMO alpine:3.21",
    "FROM a:1\nhunter2-x7Kq9",
    "FROM a:1\nRUN <<EOF\nx",
    "# escape=x\nFROM a:1",
    `FROM a:\${TAG}\nBOGUS x`,
  ])("refuses the Compose file for %p", (text) => {
    const read = () => readComposeFile(service(text), FILE);

    expect(read).toThrow("The dockerfile_inline of 'web' cannot be read");
    expect(read).toThrow(
      expect.objectContaining({ _tag: "ParseError", file: FILE })
    );
    expect(read).not.toThrow("hunter2");
  });

  test.each([
    `\${BASE}\n\${STEPS}`,
    "# only a comment",
    "# syntax=acme/buildpack:1\nstack: node",
  ])("reads %p, which may be fine", (text) => {
    expect(() => readComposeFile(service(text), FILE)).not.toThrow();
  });
});

const live = (yaml: string) => {
  const { diagnostics, suppressed, warnings } = applyIgnores(
    findings({ [FILE]: yaml }),
    new Map([[FILE, readComposeIgnores(yaml)]])
  );

  return {
    live: diagnostics.map(short).filter((name) => name.startsWith("no-root")),
    suppressed: suppressed.map(short),
    warnings: warnings.map(({ line }) => line),
  };
};

describe("ignore comments and dockerfile_inline", () => {
  const IGNORE = "# docker-doctor-ignore no-root-user -- why";

  test("a comment in the text covers the next instruction", () => {
    expect(live(service(`FROM a:1\n${IGNORE}\n\nUSER 0`))).toEqual({
      live: [],
      suppressed: ["no-root-user:8"],
      warnings: [],
    });
    expect(live(service(`${IGNORE}\nFROM a:1\nUSER 0`)).live).toEqual([
      "no-root-user:7",
    ]);
  });

  test("a comment for the whole text leaves the other services alone", () => {
    const covered = service(
      `# docker-doctor-ignore-file no-root-user\nFROM a:1\nUSER 0`
    );

    const other = service("FROM a:1\nUSER 0")
      .replace("services:\n", "")
      .replace("web:", "api:");

    expect(live(covered + other)).toMatchObject({
      live: ["no-root-user:12"],
      suppressed: ["no-root-user:7"],
    });
  });

  test("a comment for the whole of a quoted text covers it", () => {
    const quoted = `services:
  web:
    build:
      dockerfile_inline: "# docker-doctor-ignore-file no-root-user\\nFROM a:1\\nUSER 0"
`;

    expect(live(quoted)).toMatchObject({
      live: [],
      suppressed: ["no-root-user:4"],
    });
  });

  test("a YAML comment covers the line below it", () => {
    const quoted = `services:
  web:
    build:
      ${IGNORE}
      dockerfile_inline: "FROM a:1\\nUSER 0"
`;

    expect(live(quoted).live).toEqual([]);
    expect(
      live(`# docker-doctor-ignore-file no-root-user\n${service(ROOT_TEXT)}`)
        .live
    ).toEqual([]);
  });

  test("a warning names the line of the Compose file", () => {
    expect(
      live(service(`FROM a:1\n# docker-doctor-ignore no-such-rule\nUSER 0`))
        .warnings
    ).toEqual([6]);
  });

  test("a text that two services share is read once", () => {
    const yaml = `x-text: &text |
  FROM a:1
  # docker-doctor-ignore no-such-rule
  USER 0
services:
  a: { build: { dockerfile_inline: *text } }
  b: { build: { dockerfile_inline: *text } }
`;

    expect(live(yaml).warnings).toEqual([3]);
  });
});

const prints = (yaml: string): string[] =>
  fingerprintDiagnostics(findings({ [FILE]: yaml }), { [FILE]: yaml })
    .map(({ fingerprint, rule }) => `${rule} ${fingerprint}`)
    .toSorted();

describe("the fingerprints of dockerfile_inline", () => {
  const text = `FROM node:latest\nENV DB_PASSWORD=${SECRET}\nUSER root`;

  test("stay when the lines around the text move", () => {
    const below = service(`\n# two\n${text}`);
    const moved = `# one\n\n${below}`;

    expect(prints(moved)).toEqual(prints(service(text)));
  });

  test("stay when a secret changes", () => {
    expect(prints(service(text.replace("hunter2", "hunter3")))).toEqual(
      prints(service(text))
    );
  });

  test("do not hide a bug of the parser", async () => {
    const yaml = service(text);
    const found = findings({ [FILE]: yaml });

    const parserModule = await import("../src/parsers/dockerfile-parser");
    const parser = spyOn(parserModule, "parseDockerfile");

    try {
      parser.mockImplementation(() => {
        throw new TypeError("a bug");
      });

      expect(() => fingerprintDiagnostics(found, { [FILE]: yaml })).toThrow(
        "a bug"
      );
    } finally {
      parser.mockRestore();
    }
  });

  test("tell the instructions and the services apart", () => {
    const renamed = service(text).replace("web:", "api:");
    const all = [...prints(service(text)), ...prints(renamed)];

    expect(new Set(all).size).toBe(all.length);
    expect(prints(service(text))).not.toEqual(
      prints(service(text.replace("node:latest", "ruby:latest")))
    );
  });
});

import { describe, expect, test } from "bun:test";

import {
  parseDockerfile,
  readComposeFile,
  createComposeLocator,
  runComposeFiles,
  runDockerfileRules,
} from "../src/index";

const rulesOf = (...lines: string[]): string[] =>
  runDockerfileRules(parseDockerfile(lines.join("\n")), "Dockerfile", []).map(
    ({ rule }) => rule.replace("docker-doctor/", "")
  );

test("require-labels reads the nearest stage above that has the name", () => {
  const labelled = ["FROM alpine:3.20 AS base", "LABEL a=b"];
  const bare = ["FROM alpine:3.20 AS base", "COPY . ."];

  expect(rulesOf(...labelled, ...bare, "FROM base")).toContain(
    "require-labels"
  );
  expect(rulesOf(...bare, ...labelled, "FROM base")).not.toContain(
    "require-labels"
  );
});

const COPY_B = "COPY --from=b /a /a";

describe("require-healthcheck", () => {
  const RULE = "require-healthcheck";
  const CMD = 'CMD ["node", "a.js"]';
  const PROBE = "HEALTHCHECK CMD true";

  test("reads the stages that the final image builds on", () => {
    expect(rulesOf("FROM a AS b", CMD, "FROM b")).toContain(RULE);
    expect(rulesOf("FROM a AS b", PROBE, "FROM b", CMD)).not.toContain(RULE);
    expect(
      rulesOf("FROM a AS b", `ONBUILD ${PROBE}`, "FROM b", CMD)
    ).not.toContain(RULE);
  });

  test("leaves out the stages that the image does not hold", () => {
    expect(rulesOf("FROM a AS b", PROBE, "FROM a", CMD)).toContain(RULE);
    expect(rulesOf("FROM a AS b", CMD, "FROM a", COPY_B)).not.toContain(RULE);
  });
});

describe("an image on scratch that names no command", () => {
  const FILES = ["FROM scratch", "COPY rootfs /"];
  const ROOT = "no-root-user";

  test("runs nothing as root", () => {
    expect(rulesOf(...FILES)).not.toContain(ROOT);
    expect(rulesOf(...FILES, "USER root")).not.toContain(ROOT);
    expect(rulesOf(...FILES, "EXPOSE 80")).not.toContain("require-healthcheck");
    expect(rulesOf("FROM scratch AS a", "COPY . /", "FROM a")).not.toContain(
      ROOT
    );
  });

  test("runs as root once it names one", () => {
    for (const command of ['CMD ["/app"]', 'ENTRYPOINT ["/app"]']) {
      expect(rulesOf(...FILES, command)).toContain(ROOT);
      expect(
        rulesOf("FROM scratch AS a", command, "FROM a", "COPY . /")
      ).toContain(ROOT);
    }
  });

  test("still asks for labels, which a registry shows", () => {
    expect(rulesOf(...FILES)).toContain("require-labels");
  });

  test("says nothing of a base that may bring a command", () => {
    expect(rulesOf("FROM alpine:3.20", "COPY rootfs /")).toContain(ROOT);
  });

  test.each([
    ["", false],
    ["    command: /app", true],
    ["    entrypoint: [/app]", true],
    ["    command: null", false],
  ])("built by a service with %p", (setting, isReported) => {
    const content = `services:
  app:
    build:
      context: .
      dockerfile_inline: |
        FROM scratch
        COPY rootfs /
${setting}
`;

    const [findings = []] = runComposeFiles([
      {
        compose: readComposeFile(content, "compose.yaml"),
        file: "compose.yaml",
        locate: createComposeLocator(content),
      },
    ]).values();

    expect(findings.some(({ rule }) => rule.endsWith(ROOT))).toBe(isReported);
  });
});

const service = (name: string, ...settings: string[]): string =>
  [`  ${name}:`, ...settings.map((setting) => `    ${setting}`)].join("\n");

// The findings of the rule in the Dockerfile, as the CLI adds them up.
const linesOf = (
  rule: string,
  dockerfile: readonly string[],
  ...files: string[]
): number[] => {
  const file = "Dockerfile";
  const instructions = parseDockerfile(dockerfile.join("\n"));

  const built = runComposeFiles(
    files.map((content, index) => ({
      compose: readComposeFile(content, `${index}/compose.yaml`),
      file: index === 0 ? "compose.yaml" : `${index}/compose.yaml`,
      locate: createComposeLocator(content),
    })),
    { dockerfiles: new Map([[file, { instructions }]]) }
  );

  return [
    ...runDockerfileRules(instructions, file, [file]),
    ...(built.get(file) ?? []),
  ].flatMap((finding) =>
    finding.rule === `docker-doctor/${rule}` ? [finding.line ?? 0] : []
  );
};

const project = (...services: string[]): string =>
  ["services:", ...services, ""].join("\n");

type Case = [name: string, ...files: string[]];

const BUILD = "build: .";
const COMMAND = "command: /tool";
const RUN_TOOL = service("run", "image: acme/tool:1", COMMAND);
const EXTENDS = "extends: { file: common.yaml, service: x }";

const inlineRunsAsRoot = (...services: string[]): boolean => {
  const content = project(...services);

  const [findings = []] = runComposeFiles([
    {
      compose: readComposeFile(content, "compose.yaml"),
      file: "compose.yaml",
    },
  ]).values();

  return findings.some(({ rule }) => rule.endsWith("/no-root-user"));
};

describe("an image of files that Compose may start", () => {
  const FILES = ["FROM scratch", "COPY tool /tool"];
  const PORT = [...FILES, "EXPOSE 80"];

  const MAY_START: Case[] = [
    ["its service", project(service("a", BUILD, COMMAND))],
    [
      "a service that extends another file",
      project(service("a", BUILD, EXTENDS)),
    ],
    ["another file alone", project(service("a", EXTENDS))],
    [
      "a service that extends one of the same file, which extends another file",
      project(service("a", BUILD, "extends: b"), service("b", EXTENDS)),
    ],
    [
      "another service with its image",
      project(service("build", BUILD, "image: acme/tool:1"), RUN_TOOL),
    ],
    [
      "another service with a tag of the build",
      project(
        service("build", "build: { context: ., tags: [acme/tool:1] }"),
        RUN_TOOL
      ),
    ],
    ["a service with an image that nothing here builds", project(RUN_TOOL)],
    [
      "a service of another project",
      project(service("build", BUILD, "image: acme/tool:1")),
      project(RUN_TOOL),
    ],
    [
      "a context that only the environment knows",
      project(service("a", `build: \${CTX}`, COMMAND)),
    ],
    [
      "a Dockerfile that only the environment knows",
      project(
        service("a", `build: { context: ., dockerfile: "\${F}" }`, COMMAND)
      ),
    ],
    [
      "a context outside of the scan",
      project(service("a", "build: https://example.com/a.git", COMMAND)),
    ],
    [
      "a file that is not in the scan",
      project(service("a", "build: ./link", COMMAND)),
    ],
    [
      "a step before the service",
      project(service("a", BUILD, `pre_start: [{ ${COMMAND} }]`)),
    ],
    ["an included file", `include: [b.yaml]\n${project(service("a", BUILD))}`],
    ["an included file alone", "include: [b.yaml]\n"],
    [
      "an addition to a service of another file",
      project(service("a", "user: root")),
    ],
  ];

  test.each(MAY_START)("runs as root with %s", (_name, ...files) => {
    expect(linesOf("no-root-user", FILES, ...files)).toEqual([1]);
    expect(linesOf("require-healthcheck", PORT, ...files)).toEqual([1]);
  });

  const STARTS_NOTHING: Case[] = [
    ["no service"],
    ["its service", project(service("a", BUILD))],
    [
      "a service that takes the command away",
      project(service("a", BUILD, "command: null")),
    ],
    [
      "another service that names no command",
      project(service("build", BUILD), service("db", "image: postgres:17")),
    ],
    [
      "a command in the image of another Dockerfile",
      project(
        service("build", BUILD),
        service(
          "b",
          "image: acme/b:1",
          "build: { dockerfile_inline: FROM b:1 }"
        ),
        service("c", "image: acme/b:1", COMMAND)
      ),
    ],
    [
      "a service that extends one of the same file",
      project(service("a", "extends: b"), service("b", BUILD)),
    ],
  ];

  test.each(STARTS_NOTHING)("runs nothing with %s", (_name, ...files) => {
    expect(linesOf("no-root-user", FILES, ...files)).toEqual([]);
    expect(linesOf("require-healthcheck", PORT, ...files)).toEqual([]);
  });

  test("runs what a named context puts in the place of its base", () => {
    const stages = [
      "FROM scratch AS base",
      "COPY a /",
      "FROM base",
      "COPY b /",
    ];

    const contexts =
      "build: { context: ., additional_contexts: { base: ../base } }";

    expect(
      linesOf("no-root-user", stages, project(service("a", contexts)))
    ).toEqual([3]);
  });

  test("can be the text of a service", () => {
    const text = `build: { dockerfile_inline: "FROM scratch\\nCOPY a /" }`;

    expect(inlineRunsAsRoot(service("a", text, "image: a:1"))).toBe(false);
    expect(inlineRunsAsRoot(service("a", text, EXTENDS))).toBe(true);
    expect(
      inlineRunsAsRoot(
        service("a", text, "image: a:1"),
        service("b", "image: a:1", COMMAND)
      )
    ).toBe(true);
  });
});

describe("a stage that Compose builds as the final one", () => {
  const RULE = "require-healthcheck";

  const STAGES = [
    "FROM node:22-slim AS base",
    "FROM base AS prod",
    "EXPOSE 3000",
    'CMD ["node", "a.js"]',
    "FROM base AS test",
    "RUN npm test",
  ];

  const built = (build: string): string => project(service("a", build));

  const target = (name: string): string =>
    built(`build: { context: ., target: "${name}" }`);

  test.each([
    ["the target", target("prod")],
    ["a target that only the environment knows", target(`\${TARGET}`)],
    ["a target that the file does not have", target("1")],
    ["a service of another file", project(service("a", BUILD, EXTENDS))],
    ["a context that only the environment knows", built(`build: \${CTX}`)],
  ])("has no probe with %s", (_name, compose) => {
    expect(linesOf(RULE, STAGES, compose)).toEqual([1]);
  });

  const BUILDS_LAST: Case[] = [
    ["no service"],
    ["the last stage", built(BUILD)],
    ["the target of the last stage", target("test")],
    ["an image that nothing here builds", project(RUN_TOOL)],
  ];

  test.each(BUILDS_LAST)("starts nothing with %s", (_name, ...files) => {
    expect(linesOf(RULE, STAGES, ...files)).toEqual([]);
  });

  test("counts when a file has more builds than are judged", () => {
    const long = [
      `# ${"a".repeat(10)}`,
      ...STAGES,
      `RUN echo ${"a".repeat(9000)}`,
    ];

    const services = Array.from({ length: 40 }, (_, index) =>
      service(
        `a${index}`,
        `build: { context: ., target: test, args: { A: "${index}" } }`
      )
    );

    expect(
      linesOf(
        RULE,
        ["ARG A", ...long],
        project(
          ...services,
          service("last", "build: { context: ., target: prod }")
        )
      )
    ).toEqual([1]);
  });

  test("can be one that an argument picks", () => {
    const picked = [...STAGES.slice(0, 4), "ARG BASE", `FROM \${BASE}`];

    expect(linesOf(RULE, ["ARG BASE", ...picked])).toEqual([1]);
  });

  test("names the service in the message", () => {
    const [finding] = [
      ...(runComposeFiles(
        [
          {
            compose: readComposeFile(target("prod"), "c"),
            file: "compose.yaml",
          },
        ],
        {
          dockerfiles: new Map([
            [
              "Dockerfile",
              { instructions: parseDockerfile(STAGES.join("\n")) },
            ],
          ]),
        }
      ).get("Dockerfile") ?? []),
    ];

    expect(finding?.message).toBe(
      "No HEALTHCHECK instruction was found for the final image. Containers running services should expose healthchecks to enable auto-healing. This is the build of service 'a' of compose.yaml, whose target is 'prod'."
    );
  });
});

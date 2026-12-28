import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { parseDockerfileDirectives } from "../src/parsers/dockerfile-directives";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runComposeFiles } from "../src/runners/compose-runner";
import type { Diagnostic, RuleSeverity } from "../src/types/index";

const FILE = "compose.yaml";

// The findings of the Dockerfiles that only the Compose files bring.
const findings = (
  composeFiles: Record<string, string>,
  dockerfiles: Record<string, string>,
  rulesConfig?: Record<string, RuleSeverity>
): Diagnostic[] => {
  const results = runComposeFiles(
    Object.entries(composeFiles).map(([file, yaml]) => ({
      compose: readComposeFile(yaml, file),
      file,
      locate: createComposeLocator(yaml),
    })),
    {
      dockerfiles: new Map(
        Object.entries(dockerfiles).map(([file, text]) => [
          file,
          {
            directives: parseDockerfileDirectives(text),
            instructions: parseDockerfile(text, file),
          },
        ])
      ),
      rulesConfig,
    }
  );

  return Object.keys(dockerfiles).flatMap((file) => results.get(file) ?? []);
};

const short = ({ file, line, rule }: Diagnostic): string =>
  `${file}:${line} ${rule.slice("docker-doctor/".length)}`;

const service = (settings: string): string =>
  `services:\n  web:\n    build:\n      context: .\n${settings}`;

const scan = (settings: string, dockerfile: string): string[] =>
  findings({ [FILE]: service(settings) }, { Dockerfile: dockerfile }).map(
    short
  );

const ARGS = `ARG TAG=22
FROM node:$TAG
ARG RUN_AS=node
ARG URL=./app.tgz
ADD $URL /app/
USER $RUN_AS
`;

const STAGES = `FROM node:22 AS Dev
RUN true
FROM node:22 AS prod
USER node
`;

describe("the arguments that a service passes to a Dockerfile", () => {
  test.each([
    ["      args: { RUN_AS: root }", ["Dockerfile:6 no-root-user"]],
    ["      args: [RUN_AS=0]", ["Dockerfile:6 no-root-user"]],
    ["      args: { TAG: latest }", ["Dockerfile:2 pin-image-version"]],
    [
      `      args:\n        TAG: \${T:-latest}`,
      ["Dockerfile:2 pin-image-version"],
    ],
    [
      "      args: { URL: https://a.test/app.tgz }",
      ["Dockerfile:5 no-add-remote"],
    ],
  ])("bring a finding with %p", (settings, expected) => {
    expect(scan(settings, ARGS)).toEqual(expected);
  });

  test.each([
    "",
    "      args: { RUN_AS: app, TAG: '20' }",
    "      args: { OTHER: root }",
    "      args: [RUN_AS, TAG]",
    `      args:\n        RUN_AS: \${WHO}\n        TAG: \${T}`,
    "      args: { RUN_AS: root }\n    user: '1000'",
    "      args: { RUN_AS: root }\n    provider: { type: x }",
    "      args: { RUN_AS: root }\n      dockerfile_inline: 'FROM a:1'",
    "      args: { RUN_AS: root }\n      dockerfile: Dockerfile.dev",
    `      args: { RUN_AS: root }\n      dockerfile: "\${FILE}"`,
  ])("bring none with %p", (settings) => {
    expect(scan(settings, ARGS)).toEqual([]);
  });

  test("leave a user of a base image unknown that nobody knows", () => {
    const text =
      "ARG BASE=gcr.io/distroless/static-debian12:nonroot\nFROM $BASE\n";

    expect(scan("      args: [BASE]", text)).toEqual([]);
    expect(scan("      args: { BASE: 'debian:12' }", text)).toEqual([
      "Dockerfile:2 no-root-user",
    ]);
  });

  test("leave a named context unknown that nobody knows", () => {
    const text = "ARG BASE=node:22\nFROM $BASE\n";
    const args = "      args: { BASE: base }\n      additional_contexts:";

    expect(scan(`${args} { base: service:base }`, text)).toEqual([]);
    expect(scan(`${args} { base: docker-image://node:22 }`, text)).toEqual([]);
    expect(scan(args, text)).toEqual(["Dockerfile:2 pin-image-version"]);
  });

  test("leave an image unknown that holds a secret", () => {
    const text = "ARG BASE=node:22\nFROM $BASE\nUSER node\n";
    const secret = ["API_TOKEN", "notareal1"].join("=");

    expect(scan("      args: { BASE: app/a }", text)).toEqual([
      "Dockerfile:2 pin-image-version",
    ]);
    expect(scan(`      args: { BASE: '${secret}' }`, text)).toEqual([]);
  });

  test("leave an image that the project builds alone", () => {
    const text = "ARG BASE=node:22\nFROM $BASE\nUSER node\n";
    const app = "  app: { image: my-app, build: { context: app } }\n";

    const scanBase = (base: string, others = ""): string[] => {
      const web = service(`      args: { BASE: ${base} }`);

      return findings(
        { [FILE]: `${web}\n${others}` },
        { Dockerfile: text }
      ).map(short);
    };

    expect(scanBase("my-app", app)).toEqual([]);
    expect(scanBase("my-app:latest", app)).toEqual([]);
    expect(scanBase("my-app")).toEqual(["Dockerfile:2 pin-image-version"]);
    expect(scanBase("other", app)).toEqual(["Dockerfile:2 pin-image-version"]);
  });

  test("are named with the service in the message", () => {
    const [found] = findings(
      { [FILE]: service("      args: { RUN_AS: root }") },
      { Dockerfile: ARGS }
    );

    expect(found?.message).toContain(
      "resolves to 'root' in the build of service 'web' of compose.yaml"
    );
  });

  test("repeat no finding that the Dockerfile has by default", () => {
    expect(scan("      args: { TAG: latest }", "ARG TAG\nFROM node\n")).toEqual(
      []
    );
    expect(
      scan("      args: { U: '0' }", "FROM a:1\nARG U=root\nUSER $U\n")
    ).toEqual([]);
  });
});

const scanStages = (yaml: string): string[] =>
  findings({ [FILE]: yaml }, { Dockerfile: STAGES }).map(short);

describe("the target that a service builds", () => {
  test("is judged as the image that ships", () => {
    const [found, ...others] = findings(
      { [FILE]: service("      target: dev") },
      { Dockerfile: STAGES }
    );

    expect(others).toEqual([]);
    expect(found).toMatchObject({
      category: "Security",
      file: "Dockerfile",
      line: 1,
      rule: "docker-doctor/no-root-user",
      severity: "warning",
    });
    expect(found?.message).toEndWith(
      "This is the build of service 'web' of compose.yaml, whose target is 'dev'."
    );
  });

  test.each([
    "      target: prod",
    "      target: PROD",
    "      target: missing",
    `      target: \${TARGET}`,
    "      target: dev\n    user: node",
  ])("brings no finding with %p", (settings) => {
    expect(scan(settings, STAGES)).toEqual([]);
  });

  test("adds nothing to a Dockerfile that runs as root by default", () => {
    const text = "FROM node:22 AS dev\nRUN true\nFROM node:22 AS prod\n";

    expect(
      findings({ [FILE]: service("      target: dev") }, { Dockerfile: text })
    ).toEqual([]);
  });

  test("may run as root in a job that ends", () => {
    const build = "build: { context: ., target: dev }";
    const job = `  job:\n    ${build}\n`;

    const waiting = `  web:
    image: nginx:1.27
    depends_on: { job: { condition: service_completed_successfully } }
`;

    expect(scanStages(`services:\n${job}`)).toEqual([
      "Dockerfile:1 no-root-user",
    ]);
    expect(scanStages(`services:\n${job}${waiting}`)).toEqual([]);
    expect(scanStages(`jobs:\n${job}`)).toEqual([]);
  });

  test("has the severity of the config", () => {
    const rule = "docker-doctor/no-root-user";
    const yaml = { [FILE]: service("      target: dev") };

    expect(findings(yaml, { Dockerfile: STAGES }, { [rule]: "off" })).toEqual(
      []
    );
    expect(
      findings(yaml, { Dockerfile: STAGES }, { [rule]: "error" })
    ).toMatchObject([{ severity: "error" }]);
  });
});

describe("the Dockerfile that a service builds", () => {
  test.each([
    ["compose.yaml", "build: { target: dev }", "Dockerfile"],
    ["compose.yaml", "build: { context: api, target: dev }", "api/Dockerfile"],
    [
      "compose.yaml",
      "build: { context: ./api/, target: dev }",
      "api/Dockerfile",
    ],
    [
      "compose.yaml",
      "build: { context: api, dockerfile: ../x.dockerfile, target: dev }",
      "x.dockerfile",
    ],
    [
      "deploy/compose.yaml",
      "build: { context: .., target: dev }",
      "Dockerfile",
    ],
    ["deploy/compose.yaml", "build: { target: dev }", "deploy/Dockerfile"],
  ])("is found from %s with %s", (file, build, path) => {
    const yaml = `services:\n  web:\n    ${build}\n`;

    expect(
      findings(
        { [file]: yaml },
        Object.fromEntries(
          [
            "Dockerfile",
            "api/Dockerfile",
            "deploy/Dockerfile",
            "x.dockerfile",
          ].map((name) => [name, STAGES])
        )
      ).map(short)
    ).toEqual([`${path}:1 no-root-user`]);
  });

  test("may be out of the scan", () => {
    for (const context of [
      "https://a.test/b.git",
      "git@a.test:b.git",
      "github.com/a/b",
      "/srv/app",
      "../other",
      `"\${DIR}"`,
    ]) {
      const yaml = `services:\n  web:\n    build: { context: ${context}, target: dev }\n`;

      expect(findings({ [FILE]: yaml }, { Dockerfile: STAGES })).toEqual([]);
    }
  });
});

describe("several builds of one Dockerfile", () => {
  test("have one finding for each line", () => {
    const yaml = `services:
  a: { build: { context: ., args: { RUN_AS: root } } }
  b: { build: { context: ., args: { RUN_AS: "0" } } }
  c: { build: { context: ., args: { TAG: latest } } }
`;

    expect(findings({ [FILE]: yaml }, { Dockerfile: ARGS }).map(short)).toEqual(
      ["Dockerfile:6 no-root-user", "Dockerfile:2 pin-image-version"]
    );
  });

  test("are those that an override leaves", () => {
    const other = service("      target: prod");
    const dev = service("      target: dev");

    const at = (file: string) =>
      findings({ [FILE]: dev, [file]: other }, { Dockerfile: STAGES }).length;

    expect(at("compose.override.yaml")).toBe(0);
    expect(at("compose.prod.yaml")).toBe(1);
    expect(
      findings(
        { [FILE]: other, "compose.override.yaml": dev },
        { Dockerfile: STAGES }
      )
    ).toHaveLength(1);
  });
});

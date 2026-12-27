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

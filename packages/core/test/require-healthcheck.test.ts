import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  parseDockerfile,
  readComposeFile,
  runComposeFiles,
  runDockerfileRules,
} from "../src/index";

const RULE = "docker-doctor/require-healthcheck";
const PROBE = "HEALTHCHECK CMD wget -q --spider http://localhost/ || exit 1";

const messages = (...lines: string[]): string[] =>
  runDockerfileRules(parseDockerfile(lines.join("\n")), "Dockerfile", [])
    .filter(({ rule }) => rule === RULE)
    .map(({ message }) => message);

test("a file without one is reported at its first line", () => {
  const lines = runDockerfileRules(
    parseDockerfile("# syntax=docker/dockerfile:1\n\nFROM a:1\nEXPOSE 80"),
    "Dockerfile",
    []
  )
    .filter(({ rule }) => rule === RULE)
    .map(({ line }) => line);

  expect(lines).toEqual([1]);
});

describe("a HEALTHCHECK in a stage the final image does not build on", () => {
  test("is reported when the final image starts a service", () => {
    expect(
      messages(
        "FROM node:22-alpine AS build",
        PROBE,
        "FROM nginx:1.29-alpine",
        "COPY --from=build /app /usr/share/nginx/html",
        "EXPOSE 80"
      )
    ).toEqual([
      "The final image has no HEALTHCHECK, because the one in this file is in a stage that it does not build on. Containers running services should expose healthchecks to enable auto-healing.",
    ]);
  });

  test("is reported behind a mount from that stage", () => {
    expect(
      messages(
        "FROM node:22-alpine AS build",
        PROBE,
        "FROM nginx:1.29-alpine",
        "RUN --mount=type=bind,from=build,target=/a cp /a/x /x",
        'CMD ["nginx"]'
      )
    ).toHaveLength(1);
  });

  test.each([
    ["--from=checks"],
    ['--from="checks"'],
    ["--chown=1:1 --from='Checks'"],
    ["--from=0"],
  ])("is reported behind COPY %s", (flags) => {
    expect(
      messages(
        "FROM --platform=$BUILDPLATFORM alpine:3.20 AS checks",
        PROBE,
        "FROM alpine:3.20",
        `COPY ${flags} /x /x`,
        'CMD ["sleep", "infinity"]'
      )
    ).toHaveLength(1);
  });

  test.each([
    "RUN echo from=checks",
    "RUN echo --mount=type=bind,from=checks",
    "ENV A=from=checks",
    'COPY --from="" /x /x',
    "COPY from=checks /x",
  ])("is left alone behind %s, which uses no stage", (line) => {
    expect(
      messages(
        "FROM alpine:3.20 AS checks",
        PROBE,
        "FROM alpine:3.20",
        line,
        'CMD ["sleep", "infinity"]'
      )
    ).toEqual([]);
  });

  test.each([
    [
      "the final image builds on the stage",
      ["FROM a AS base", PROBE, "FROM base", 'CMD ["a"]'],
    ],
    [
      "the final image starts no service",
      ["FROM a AS app", PROBE, 'CMD ["a"]', "FROM b", "COPY --from=app /a /a"],
    ],
    // Compose, bake or `--target` can build a stage that no other one uses.
    [
      "the stage is a target of its own",
      ["FROM a AS app", PROBE, 'CMD ["a"]', "FROM b AS test", 'CMD ["t"]'],
    ],
    [
      "one more stage is a target of its own",
      [
        "FROM a AS build",
        PROBE,
        "FROM b AS test",
        "RUN test",
        "FROM c",
        "COPY --from=build /a /a",
        'CMD ["c"]',
      ],
    ],
    [
      "a variable names the base",
      [
        "ARG BASE=c",
        "FROM a AS build",
        PROBE,
        `FROM \${BASE}`,
        "COPY --from=build /a /a",
        'CMD ["c"]',
      ],
    ],
    [
      "two stages have one name",
      [
        "FROM a AS build",
        PROBE,
        "FROM b AS build",
        "FROM c",
        "COPY --from=build /a /a",
        'CMD ["c"]',
      ],
    ],
    // Compose can name the first one as a target, which has the check.
    [
      "a stage builds on one of its own name",
      [
        "FROM a AS base",
        PROBE,
        "FROM base AS base",
        "FROM c",
        "COPY --from=base /a /a",
        'CMD ["c"]',
      ],
    ],
    [
      "the final image hands one on",
      [
        "FROM a AS build",
        PROBE,
        "FROM c",
        "COPY --from=build /a /a",
        `ONBUILD ${PROBE}`,
        'CMD ["c"]',
      ],
    ],
  ])("is left alone when %s", (_name, lines) => {
    expect(messages(...lines)).toEqual([]);
  });
});

test("a file with no HEALTHCHECK is read as a whole", () => {
  const [message, ...others] = messages(
    "FROM node:22-alpine AS build",
    'CMD ["node"]',
    "FROM scratch",
    "COPY --from=build /app /"
  );

  expect(message).toStartWith("No HEALTHCHECK instruction found.");
  expect(others).toEqual([]);
});

test("a Dockerfile inside a Compose file is left alone", () => {
  const content = `services:
  web:
    build:
      context: .
      dockerfile_inline: |
        FROM node:22-alpine AS build
        ${PROBE}
        FROM nginx:1.29-alpine
        COPY --from=build /app /app
        CMD ["nginx"]
`;

  const file = "compose.yaml";

  const reports = runComposeFiles([
    {
      compose: readComposeFile(content, file),
      file,
      locate: createComposeLocator(content),
    },
  ]);

  expect(
    [...reports.values()].flat().filter(({ rule }) => rule === RULE)
  ).toEqual([]);
});

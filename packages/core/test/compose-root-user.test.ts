import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
  runComposeFiles,
} from "../src/index";

const FILE = "compose.yaml";
const OVERRIDE = "compose.override.yaml";

const scan = (files: Record<string, string>) =>
  [
    ...runComposeFiles(
      Object.entries(files).map(([file, yaml]) => ({
        compose: readComposeFile(yaml, file),
        file,
        locate: createComposeLocator(yaml),
      }))
    ),
  ].flatMap(([file, diagnostics]) =>
    diagnostics.flatMap(({ line, message, rule }) =>
      rule === "docker-doctor/no-root-user"
        ? [{ message, place: `${file}:${line}` }]
        : []
    )
  );

const places = (files: Record<string, string>) =>
  scan(files).map(({ place }) => place);

const service = (...rows: string[]): string =>
  [
    "services:",
    "  app:",
    "    image: ghcr.io/acme/app:1.4.2",
    ...rows.map((row) => `    ${row}`),
    "",
  ].join("\n");

const waiting = (condition: string): string =>
  [
    "services:",
    "  init:",
    "    image: busybox:1.37",
    "    user: root",
    "    command: chown -R 1000 /data",
    "  app:",
    "    image: ghcr.io/acme/app:1.4.2",
    `    depends_on: { init: { condition: ${condition} } }`,
    "",
  ].join("\n");

const inline = (imageUser: string, user: string): string =>
  [
    "services:",
    "  app:",
    "    build:",
    "      dockerfile_inline: |",
    "        FROM alpine:3.20",
    `        USER ${imageUser}`,
    `    user: ${user}`,
    "",
  ].join("\n");

describe("the user of a service", () => {
  test.each([
    "root",
    "ROOT",
    '"0"',
    "0",
    '"00"',
    '"0:0"',
    '"0:1000"',
    "root:docker",
    '":1000"',
    `"0:\${GID}"`,
    `\${RUN_AS:-root}`,
    `\${UID_GID:-0:0}`,
    `"\${UID:-0}:\${GID:-0}"`,
    "ContainerAdministrator",
  ])("%s is root", (user) => {
    expect(places({ [FILE]: service(`user: ${user}`) })).toEqual([`${FILE}:4`]);
  });

  test.each([
    "node",
    '"1000"',
    '"1000:0"',
    '"10"',
    "rooted",
    '""',
    "null",
    `\${UID}`,
    `\${UID:?set it}`,
    `"\${UID}:0"`,
    `\${RUN_AS:-node}`,
    `"\${UID:-1000}:\${GID:-0}"`,
  ])("%s is not", (user) => {
    expect(places({ [FILE]: service(`user: ${user}`) })).toEqual([]);
  });

  test("the message says what a default resolves to", () => {
    const [finding] = scan({
      [FILE]: service(`user: \${UID_GID:-0:0}`),
    });

    expect(finding?.message).toStartWith(
      `Service 'app' runs as root, since 'user: \${UID_GID:-0:0}' resolves to '0:0' by default.`
    );
  });

  test("the file that sets the user last reports it", () => {
    const base = service("user: root");

    expect(
      places({ [FILE]: base, [OVERRIDE]: "services: { app: { user: node } }" })
    ).toEqual([]);
    expect(
      places({
        [FILE]: service("user: node"),
        [OVERRIDE]: "services:\n  app:\n    user: root\n",
      })
    ).toEqual([`${OVERRIDE}:3`]);
  });

  test("a job that only prepares something may be root", () => {
    expect(
      places({ [FILE]: waiting("service_completed_successfully") })
    ).toEqual([]);
    expect(places({ [FILE]: waiting("service_started") })).toEqual([
      `${FILE}:4`,
    ]);
    expect(
      places({
        [FILE]: service("user: root", "deploy: { mode: replicated-job }"),
      })
    ).toEqual([]);
  });

  test("a step or a hook that runs as root is not the service", () => {
    expect(
      places({
        [FILE]: service(
          "pre_start: [{ image: busybox:1.37, command: a, user: root }]",
          "post_start: [{ command: chown app /data, user: root }]"
        ),
      })
    ).toEqual([]);
  });

  test("root over a clean inline Dockerfile is one finding, at the user", () => {
    expect(places({ [FILE]: inline("app", `"0:\${GID}"`) })).toEqual([
      `${FILE}:7`,
    ]);
    expect(places({ [FILE]: inline("app", "app") })).toEqual([]);
  });

  test("a user that is not root covers for the inline Dockerfile", () => {
    expect(places({ [FILE]: inline("root", '"1000"') })).toEqual([]);
    expect(places({ [FILE]: inline("root", `"0:\${GID}"`) })).toEqual([
      `${FILE}:7`,
      `${FILE}:6`,
    ]);
  });
});

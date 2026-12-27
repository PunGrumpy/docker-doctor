import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  isAnalyzableCompose,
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
    diagnostics.map(({ line, message, rule }) => ({
      message,
      place: `${file}:${line} ${rule.replace("docker-doctor/", "")}`,
    }))
  );

const places = (files: Record<string, string>) =>
  scan(files).map(({ place }) => place);

const container = (root: string, lines: string) => `${root}:
  sync:
    triggers: { manual: true }
    restart: "\${RESTART}"
    mem_limit: 64m
    ${lines}
configs:
  root: { file: / }
`;

const PINNED = "image: ghcr.io/acme/sync:1.0.0";

const RISKS = [
  ["image: ghcr.io/acme/sync:latest", "pin-service-image"],
  [`${PINNED}\n    privileged: true`, "no-privileged-service"],
  [`${PINNED}\n    cap_add: [ALL]`, "no-privileged-service"],
  [`${PINNED}\n    pid: host`, "no-host-namespaces"],
  [`${PINNED}\n    cap_add: [SYS_ADMIN]`, "no-weakened-confinement"],
  [`${PINNED}\n    devices: [/dev/sda]`, "no-weakened-confinement"],
  [
    `${PINNED}\n    volumes: ["/var/run/docker.sock:/var/run/docker.sock"]`,
    "no-docker-socket-mount",
  ],
  [`${PINNED}\n    use_api_socket: true`, "no-docker-socket-mount"],
  [`${PINNED}\n    volumes: ["/:/host:ro"]`, "no-broad-bind-mount"],
  [`${PINNED}\n    configs: [root]`, "no-broad-bind-mount"],
  [`${PINNED}\n    volumes: ["/srv/a:/a"]`, "prefer-read-only-bind-mount"],
  [
    `${PINNED}\n    environment: { API_TOKEN: hunter2-x7Kq9 }`,
    "no-plaintext-secrets",
  ],
  [`${PINNED}\n    depends_on: [db]`, "use-depends-on-condition"],
  [`${PINNED}\n    models: [llm]`, "undefined-model-reference"],
] as const;

describe("a job", () => {
  test.each(RISKS)("with `%s` is judged as a service is", (lines, rule) => {
    const service = places({ [FILE]: container("services", lines) });
    const job = places({ [FILE]: container("jobs", lines) });

    expect(job).toEqual(service);
    expect(job).toHaveLength(1);
    expect(job[0]).toEndWith(` ${rule}`);
  });

  test("is named as one", () => {
    const [finding] = scan({
      [FILE]: container("jobs", `${PINNED}\n    privileged: true`),
    });

    expect(finding?.message).toStartWith("Job 'sync' runs in privileged mode.");
  });

  test("needs no restart policy and no limits", () => {
    const yaml = `jobs:\n  sync:\n    ${PINNED}\n    triggers: { manual: true }\n`;

    expect(scan({ [FILE]: yaml })).toEqual([]);
    expect(isAnalyzableCompose(readComposeFile(yaml, FILE).document)).toBe(
      true
    );
  });

  test("takes the settings of the job it extends, not of a service", () => {
    const yaml = `services:
  base:
    image: ghcr.io/acme/web:1.4.2
    restart: always
    mem_limit: 64m
jobs:
  base:
    image: ghcr.io/acme/sync:1.0.0
    triggers: { manual: true }
    privileged: true
  sync:
    extends: base
`;

    expect(
      scan({ [FILE]: yaml }).map(({ message }) => message.slice(0, 30))
    ).toEqual([
      "Job 'base' runs in privileged ",
      "Job 'sync' runs in privileged ",
    ]);
    // Both point at the line that holds the setting.
    expect(new Set(places({ [FILE]: yaml }))).toEqual(
      new Set([`${FILE}:10 no-privileged-service`])
    );
  });

  test("is merged with the job of the other file", () => {
    const base = container("jobs", PINNED);
    const override = `jobs:\n  sync:\n    privileged: true\n`;

    for (const overlay of [OVERRIDE, "compose.prod.yaml"]) {
      expect(places({ [FILE]: base, [overlay]: override })).toEqual([
        `${overlay}:3 no-privileged-service`,
      ]);
    }

    expect(
      places({
        [FILE]: container("jobs", `${PINNED}\n    privileged: true`),
        [OVERRIDE]: `jobs:\n  sync:\n    privileged: false\n`,
      })
    ).toEqual([]);
  });

  test("may run an image that a service builds", () => {
    const yaml = `services:
  web:
    build: .
    image: acme/web
    restart: always
    mem_limit: 64m
jobs:
  sync:
    image: acme/web
    triggers: { manual: true }
`;

    expect(scan({ [FILE]: yaml })).toEqual([]);
  });

  test("is told apart from a socket proxy of the same name", () => {
    const yaml = `services:
  proxy:
    image: tecnativa/docker-socket-proxy:0.3.0
    restart: always
    mem_limit: 64m
    volumes: ["/var/run/docker.sock:/var/run/docker.sock:ro"]
jobs:
  proxy:
    ${PINNED}
    triggers: { manual: true }
`;

    expect(scan({ [FILE]: yaml })).toEqual([]);
  });
});

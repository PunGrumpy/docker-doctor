import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { runComposeFiles } from "../src/runners/compose-runner";

const FILE = "compose.yaml";
const OVERRIDE = "compose.override.yaml";

const HOOK_RULES = new Set([
  "no-broad-bind-mount",
  "no-docker-socket-mount",
  "no-host-namespaces",
  "no-plaintext-secrets",
  "no-privileged-service",
  "no-weakened-confinement",
  "prefer-read-only-bind-mount",
]);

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
    diagnostics.flatMap(({ line, message, rule }) => {
      const key = rule.replace("docker-doctor/", "");

      return HOOK_RULES.has(key) ? [{ file, key, line, message }] : [];
    })
  );

const locations = (files: Record<string, string>) =>
  scan(files).map(({ file, key, line }) => `${file}:${line} ${key}`);

describe("post_start and pre_stop hooks", () => {
  test.each(["post_start", "pre_stop"])(
    "a privileged %s hook is reported at its privileged line",
    (hook) => {
      const [finding, ...rest] = scan({
        [FILE]: `services:
  web:
    image: nginx:1.27
    ${hook}:
      - command: ./first.sh
      - command: ./second.sh
        privileged: true
`,
      });

      expect(rest).toEqual([]);
      expect(finding).toMatchObject({ key: "no-privileged-service", line: 7 });
      expect(finding?.message).toStartWith(`Service 'web' ${hook} hook 2 `);
    }
  );

  test("a literal secret is reported in the map and the list form", () => {
    const findings = scan({
      [FILE]: `services:
  web:
    image: nginx:1.27
    post_start:
      - command: ./register.sh
        environment:
          DB_PASSWORD: fake-value-1
    pre_stop:
      - command: ./leave.sh
        environment:
          - REGION=eu
          - DB_PASSWORD=fake-value-2
`,
    });

    expect(findings.map(({ key, line }) => [key, line])).toEqual([
      ["no-plaintext-secrets", 7],
      ["no-plaintext-secrets", 12],
    ]);
    expect(findings[0]?.message).toStartWith(
      "Potential secret in service 'web' post_start hook 1 environment: 'DB_PASSWORD'."
    );
  });

  test("settings a hook cannot have are not read", () => {
    expect(
      scan({
        [FILE]: `services:
  web:
    image: nginx:1.27
    post_start:
      - command: ./register.sh
        pid: host
        cap_add: [ALL]
        volumes: ["/:/host"]
`,
      })
    ).toEqual([]);
  });
});

describe("pre_start steps", () => {
  const RISKY_STEP = `services:
  web:
    image: nginx:1.27
    pre_start:
      - command: ./migrate.sh
      - image: busybox:1.37
        privileged: true
        cap_add: [ALL]
        pid: host
        security_opt: ["seccomp:unconfined"]
        volumes:
          - /var/run/docker.sock:/var/run/docker.sock
          - /:/host
        environment:
          DB_PASSWORD: fake-value
`;

  test("report each risky setting at the step's line", () => {
    const findings = scan({ [FILE]: RISKY_STEP });

    expect(findings.map(({ key, line }) => [key, line])).toEqual([
      ["no-privileged-service", 7],
      ["no-privileged-service", 8],
      ["no-host-namespaces", 9],
      ["no-weakened-confinement", 10],
      ["no-docker-socket-mount", 12],
      ["no-broad-bind-mount", 13],
      ["prefer-read-only-bind-mount", 13],
      ["no-plaintext-secrets", 15],
    ]);

    for (const { message } of findings) {
      expect(message).toMatch(/service 'web' pre_start step 2 /iu);
    }
  });

  test("use_api_socket on a step is reported", () => {
    expect(
      locations({
        [FILE]: `services:
  web:
    pre_start:
      - command: ./migrate.sh
        use_api_socket: true
`,
      })
    ).toEqual(["compose.yaml:5 no-docker-socket-mount"]);
  });

  test("a step does not repeat what the service sets", () => {
    expect(
      locations({
        [FILE]: `services:
  web:
    privileged: true
    pre_start:
      - command: ./migrate.sh
`,
      })
    ).toEqual(["compose.yaml:3 no-privileged-service"]);
  });

  test("a step does not need a restart policy or resource limits", () => {
    const yaml = `services:
  web:
    image: nginx:1.27
    restart: always
    mem_limit: 256m
    pre_start:
      - command: ./migrate.sh
`;

    const diagnostics = runComposeFiles([
      {
        compose: readComposeFile(yaml, FILE),
        file: FILE,
        locate: createComposeLocator(yaml),
      },
    ]).get(FILE);

    expect(diagnostics).toEqual([]);
  });

  test.each([
    ["a string", "pre_start: [./migrate.sh]\n    post_start: [./x.sh]"],
    ["null", "pre_start: [null]\n    post_start: [null]\n    pre_stop:"],
    ["a number", "pre_start: [1]\n    post_start: [2]"],
    [
      "a mapping in place of the list",
      "pre_start: { image: busybox, privileged: true }",
    ],
  ])("an entry that is %s is skipped", (_name, hooks) => {
    expect(
      scan({
        [FILE]: `services:\n  web:\n    image: nginx:1.27\n    ${hooks}\n`,
      })
    ).toEqual([]);
  });
});

describe("hooks across files and services", () => {
  const BASE = `services:
  web:
    image: nginx:1.27
    pre_start:
      - command: ./migrate.sh
      - command: ./chown.sh
        privileged: true
    post_start:
      - command: ./register.sh
`;

  test("each finding is on the file that writes the hook", () => {
    expect(
      locations({
        [FILE]: BASE,
        [OVERRIDE]: `services:
  web:
    pre_start:
      - command: ./debug.sh
        volumes:
          - /:/host:ro
        pid: host
    post_start:
      - command: ./debug.sh
        privileged: true
        environment:
          DB_PASSWORD: fake-value
`,
      })
    ).toEqual([
      "compose.yaml:7 no-privileged-service",
      "compose.override.yaml:10 no-privileged-service",
      "compose.override.yaml:7 no-host-namespaces",
      "compose.override.yaml:6 no-broad-bind-mount",
      "compose.override.yaml:12 no-plaintext-secrets",
    ]);
  });

  test("a hook list the override replaces is not reported", () => {
    expect(
      locations({
        [FILE]: BASE,
        [OVERRIDE]: `services:
  web:
    pre_start: !override
      - command: ./migrate.sh
`,
      })
    ).toEqual([]);
  });

  test("an inherited hook is reported for each service at the parent's line", () => {
    const findings = scan({
      [FILE]: `services:
  base:
    post_start:
      - command: ./first.sh
      - command: ./register.sh
        privileged: true
        environment:
          DB_PASSWORD: fake-value
  web:
    extends: base
    post_start:
      - command: ./warm-cache.sh
      - command: ./trace.sh
        privileged: true
`,
    });

    expect(
      findings.map(({ key, line, message }) => [
        key,
        line,
        /'[^']+' post_start hook \d/u.exec(message)?.[0],
      ])
    ).toEqual([
      ["no-privileged-service", 6, "'base' post_start hook 2"],
      ["no-privileged-service", 6, "'web' post_start hook 2"],
      ["no-privileged-service", 14, "'web' post_start hook 4"],
      ["no-plaintext-secrets", 8, "'base' post_start hook 2"],
      ["no-plaintext-secrets", 8, "'web' post_start hook 2"],
    ]);
  });

  test("an inherited hook stays on its file when an override is present", () => {
    expect(
      locations({
        [FILE]: `services:
  base:
    pre_start:
      - command: ./chown.sh
        privileged: true
  web:
    extends: base
`,
        [OVERRIDE]: `services:
  web:
    pre_start:
      - command: ./debug.sh
        privileged: true
`,
      })
    ).toEqual([
      "compose.yaml:5 no-privileged-service",
      "compose.yaml:5 no-privileged-service",
      "compose.override.yaml:5 no-privileged-service",
    ]);
  });
});

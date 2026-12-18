import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { runComposeFiles } from "../src/runners/compose-runner";

const FILE = "compose.yaml";

const SECURITY_RULES = new Set([
  "no-exposed-unauthenticated-service",
  "no-host-namespaces",
  "no-privileged-service",
  "no-weakened-confinement",
  "prefer-read-only-bind-mount",
]);

const findings = (yaml: string): string[] =>
  [
    ...runComposeFiles([
      {
        compose: readComposeFile(yaml, FILE),
        file: FILE,
        locate: createComposeLocator(yaml),
      },
    ]),
  ].flatMap(([, diagnostics]) =>
    diagnostics.flatMap(({ line, rule }) => {
      const key = rule.replace("docker-doctor/", "");

      return SECURITY_RULES.has(key) ? [`${line} ${key}`] : [];
    })
  );

const service = (setting: string, image = "nginx:1.27-alpine"): string =>
  `services:
  a:
    image: ${image}
    ${setting}
`;

const bindMount = (readOnly: string): string => `services:
  a:
    image: nginx:1.27-alpine
    volumes:
      - type: bind
        source: /srv/data
        target: /data
        read_only: ${readOnly}
`;

// `docker compose config` prints each default below as the literal value.
describe("Compose security rules and a variable's default", () => {
  test.each([
    ["privileged: true", `privileged: "\${P:-true}"`],
    ["privileged: yes", `privileged: "\${P:-yes}"`],
    ["pid: host", `pid: \${PID:-host}`],
    ["ipc: host", `ipc: \${I:-host}`],
    ["uts: host", `uts: \${U:-host}`],
    ["userns_mode: host", `userns_mode: \${UN:-host}`],
    ["cap_add: [ALL]", `cap_add: ["\${C:-ALL}"]`],
    ["cap_add: [SYS_ADMIN]", `cap_add: ["\${C:-SYS_ADMIN}"]`],
    ["cap_add: [SYS_ADMIN]", `cap_add: ["\${C:-\${D:-SYS_ADMIN}}"]`],
    [
      "security_opt: [seccomp:unconfined]",
      `security_opt: ["\${S:-seccomp:unconfined}"]`,
    ],
  ])("%s written as %s gives the same finding", (literal, defaulted) => {
    const expected = findings(service(literal));

    expect(expected).not.toEqual([]);
    expect(findings(service(defaulted))).toEqual(expected);
  });

  test("an exposed Model Runner on a defaulted host network is reported", () => {
    const image = "docker/model-runner:v1.0.6";

    expect(findings(service(`network_mode: \${N:-host}`, image))).toEqual([
      "4 no-exposed-unauthenticated-service",
    ]);
  });

  test.each([
    `privileged: "\${P:-false}"`,
    `privileged: "\${P}"`,
    "privileged: $P",
    `pid: \${PID:-private}`,
    `pid: \${PID}`,
    `network_mode: \${N}`,
    `cap_add: ["\${C:-NET_BIND_SERVICE}"]`,
    `cap_add: ["\${C}"]`,
    `security_opt: ["\${S:-no-new-privileges:true}"]`,
    `security_opt: ["\${S}"]`,
  ])("%s gives no finding", (setting) => {
    expect(findings(service(setting))).toEqual([]);
  });

  test("a bind mount with read_only defaulted to true is read-only", () => {
    expect(findings(bindMount("false"))).toEqual([
      "5 prefer-read-only-bind-mount",
    ]);
    expect(findings(bindMount(`"\${RO:-true}"`))).toEqual([]);
  });
});

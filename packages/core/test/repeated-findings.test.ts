import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  parseCompose,
} from "../src/parsers/compose-parser";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { MARK_SIGN } from "../src/rules/finding-identity";
import { runComposeRules } from "../src/runners/compose-runner";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import { dropRepeats } from "../src/runners/drop-repeats";
import { fingerprintDiagnostics } from "../src/runners/fingerprint";
import { calculateScore } from "../src/scoring";
import type { FingerprintedDiagnostic } from "../src/types/index";

const findInDockerfile = (instruction: string): FingerprintedDiagnostic[] => {
  const content = `FROM node:22-slim\n${instruction}\n`;

  return fingerprintDiagnostics(
    runDockerfileRules(parseDockerfile(content), "Dockerfile", []),
    { Dockerfile: content }
  );
};

const findInCompose = (yaml: string): FingerprintedDiagnostic[] =>
  fingerprintDiagnostics(
    runComposeRules(
      parseCompose(yaml, "compose.yaml"),
      "compose.yaml",
      undefined,
      undefined,
      createComposeLocator(yaml)
    ),
    { "compose.yaml": yaml }
  );

const findInService = (setting: string): FingerprintedDiagnostic[] =>
  findInCompose(`services:\n  web:\n    image: nginx:1.27\n    ${setting}\n`);

const linesOf = (
  diagnostics: readonly FingerprintedDiagnostic[],
  rule: string
): (number | undefined)[] =>
  dropRepeats(diagnostics)
    .filter((diagnostic) => diagnostic.rule === `docker-doctor/${rule}`)
    .map(({ line }) => line);

describe("a value written twice on one line", () => {
  test.each([
    ["no-secrets-in-env", "ENV TOKEN=fakevalue1 TOKEN=fakevalue2"],
    ["no-unsafe-build-features", "RUN --network=host --network=host make"],
    [
      "no-unsafe-build-features",
      "RUN --security=insecure --security=insecure make",
    ],
  ])("gives one %s finding for %s", (rule, instruction) => {
    expect(linesOf(findInDockerfile(instruction), rule)).toEqual([2]);
  });

  test.each([
    ["no-privileged-service", "cap_add: [ALL, ALL]"],
    ["no-docker-socket-mount", 'volumes: ["/run:/a", "/run:/a"]'],
    ["no-broad-bind-mount", 'volumes: ["/etc:/a", "/etc:/a"]'],
    [
      "no-weakened-confinement",
      'security_opt: ["seccomp:unconfined", "seccomp:unconfined"]',
    ],
    ["undefined-model-reference", "models: [llm, llm]"],
    [
      "no-plaintext-secrets",
      "environment: [TOKEN=fakevalue1, TOKEN=fakevalue2]",
    ],
  ])("gives one %s finding for %s", (rule, setting) => {
    expect(linesOf(findInService(setting), rule)).toEqual([4]);
  });
});

test("two values of one rule on a line are two findings", () => {
  const setting = 'security_opt: ["seccomp:unconfined", "apparmor:unconfined"]';

  expect(linesOf(findInService(setting), "no-weakened-confinement")).toEqual([
    4, 4,
  ]);
});

describe("one host path mounted at two places in the container", () => {
  const RULES = [
    ["no-docker-socket-mount", "/var/run/docker.sock"],
    ["no-docker-socket-mount", "/run"],
    ["no-broad-bind-mount", "/etc"],
    ["prefer-read-only-bind-mount", "/srv/data"],
  ];

  test.each(RULES)("gives two %s findings for %s on one line", (rule, path) => {
    const found = findInService(`volumes: ["${path}:/a", "${path}:/b"]`);

    expect(linesOf(found, rule)).toEqual([4, 4]);
  });

  test.each(RULES)(
    "gives two %s findings for %s behind a merge key",
    (rule, path) => {
      const yaml = [
        "x-shared: &shared",
        "  volumes:",
        `    - ${path}:/a`,
        `    - { type: bind, source: ${path}, target: /b }`,
        "services:",
        "  web:",
        "    image: nginx:1.27",
        "    <<: *shared",
        "",
      ].join("\n");

      expect(linesOf(findInCompose(yaml), rule)).toHaveLength(2);
    }
  );

  test.each(RULES)("names the place in the %s finding for %s", (rule, path) => {
    const found = findInService(`volumes: ["${path}:/a"]`).filter(
      (diagnostic) => diagnostic.rule === `docker-doctor/${rule}`
    );

    expect(found.map(({ message }) => message.includes("at '/a'"))).toEqual([
      true,
    ]);
  });
});

const pairOf = (number: number): string =>
  ["Pwd", `fakevalue${number}`].join("=");

test("two values that the message hides are two findings", () => {
  expect(
    linesOf(
      findInService(`models: ["${pairOf(1)}", "${pairOf(2)}"]`),
      "undefined-model-reference"
    )
  ).toEqual([4, 4]);
});

describe("a value written twice that the message hides", () => {
  const SETTINGS = [
    ["undefined-model-reference", `models: ["${pairOf(1)}", "${pairOf(1)}"]`],
    ["no-broad-bind-mount", `volumes: ["/etc:/Pwd=a b", "/etc:/Pwd=a b"]`],
  ];

  test.each(SETTINGS)("gives one %s finding for %s", (rule, setting) => {
    expect(linesOf(findInService(setting), rule)).toEqual([4]);
  });

  test("leaves nothing of it in the finding", () => {
    const found = SETTINGS.flatMap(([, setting]) => findInService(setting));

    expect(found.length).toBeGreaterThan(0);
    expect(JSON.stringify(found)).not.toContain(MARK_SIGN);
  });
});

test("the findings of a service are the same when its name is hidden", () => {
  const added = Array.from({ length: 8 }, () => "ALL").join(", ");

  const findingsOf = (name: string): FingerprintedDiagnostic[] =>
    dropRepeats(
      findInCompose(
        `services:\n  ${name}: { image: "nginx:1.27", cap_add: [${added}] }\n`
      )
    );

  const name = ["Fk3v4", "lu3Zq9", "Ab12Cd"].join("");
  const hidden = findingsOf(name);
  const shown = findingsOf("worker");

  expect(JSON.stringify(hidden)).not.toContain(name);
  expect(hidden.map(({ rule }) => rule)).toEqual(shown.map(({ rule }) => rule));
  expect(calculateScore(hidden, 1)).toEqual(calculateScore(shown, 1));
});

test("the same value on two lines is two findings", () => {
  const setting = "cap_add:\n      - ALL\n      - ALL";

  expect(linesOf(findInService(setting), "no-privileged-service")).toEqual([
    5, 6,
  ]);
});

test("the same finding in two files is two findings", () => {
  const found = findInService("privileged: true").flatMap((finding) => [
    { ...finding, file: "a/compose.yaml" },
    { ...finding, file: "b/compose.yaml" },
  ]);

  expect(found.length).toBeGreaterThan(1);
  expect(dropRepeats(found)).toEqual(found);
});

test("two findings without a line are two findings", () => {
  const found = fingerprintDiagnostics(
    runComposeRules(
      parseCompose(
        "services:\n  web: { image: 'nginx:1.27', cap_add: [ALL, ALL] }\n",
        "compose.yaml"
      ),
      "compose.yaml"
    ),
    {}
  ).filter(({ rule }) => rule === "docker-doctor/no-privileged-service");

  expect(found.map(({ line }) => line)).toEqual([undefined, undefined]);
  expect(dropRepeats(found)).toEqual(found);
});

const CAPABILITIES = ["DAC_READ_SEARCH", "SYS_MODULE", "SYS_RAWIO"];
const ADDED_CAPABILITY = "SYS_ADMIN";
const SEEDS = Array.from({ length: 200 }, (_, seed) => seed + 1);

const createRandom = (seed: number) => {
  let state = seed;

  return (limit: number): number => {
    state = (state * 48_271) % 2_147_483_647;

    return state % limit;
  };
};

const pickCapabilities = (random: (limit: number) => number): string[] =>
  Array.from(
    { length: 1 + random(6) },
    () => CAPABILITIES[random(CAPABILITIES.length)]
  );

const findInOneLine = (
  capabilities: readonly string[]
): FingerprintedDiagnostic[] =>
  findInCompose(
    `services:\n  web: { image: "nginx:1.27", cap_add: [${capabilities.join(", ")}] }\n`
  ).filter(({ rule }) => rule === "docker-doctor/no-weakened-confinement");

const countNew = (
  baseline: readonly FingerprintedDiagnostic[],
  diagnostics: readonly FingerprintedDiagnostic[]
): number => {
  const known = new Set(baseline.map(({ fingerprint }) => fingerprint));

  return diagnostics.filter(({ fingerprint }) => !known.has(fingerprint))
    .length;
};

describe("a baseline that holds a finding for each repeat", () => {
  test("knows the finding that is left of them", () => {
    for (const seed of SEEDS) {
      const baseline = findInOneLine(pickCapabilities(createRandom(seed)));
      const now = dropRepeats(baseline);

      expect(now.length).toBeGreaterThan(0);
      expect(countNew(baseline, now)).toBe(0);
    }
  });

  test("does not know another risky value on the line", () => {
    for (const seed of SEEDS) {
      const random = createRandom(seed);
      const capabilities = pickCapabilities(random);

      const added = capabilities.toSpliced(
        random(capabilities.length + 1),
        0,
        ADDED_CAPABILITY
      );

      const baseline = findInOneLine(capabilities);
      const now = dropRepeats(findInOneLine(added));

      expect(countNew(baseline, now)).toBe(1);
      expect(countNew(dropRepeats(baseline), now)).toBeGreaterThan(0);
    }
  });
});

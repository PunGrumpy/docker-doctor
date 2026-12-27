import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
  runComposeFiles,
} from "../src/index";
import { createRandom } from "./random";

const FILE = "compose.yaml";

const rulesOf = (setting: string, entry: string): string[] => {
  const content = `services:
  llm:
    image: ollama/ollama:0.12.3
    ${setting}: [${JSON.stringify(entry)}]
`;

  const [findings = []] = runComposeFiles([
    {
      compose: readComposeFile(content, FILE),
      file: FILE,
      locate: createComposeLocator(content),
    },
  ]).values();

  return findings.map(({ rule }) => rule.replace("docker-doctor/", ""));
};

describe("a default that holds more than one part of an entry", () => {
  const EXPOSED = "no-exposed-unauthenticated-service";

  test.each([
    `\${PORT:-127.0.0.1:11434:11434}`,
    `\${PORT:-127.0.0.1:11434}:11434`,
    `\${PORT-127.0.0.1:11434}:11434`,
    `\${A:-\${B:-127.0.0.1:11434}}:11434`,
  ])("the port %s is on loopback", (port) => {
    expect(rulesOf("ports", port)).not.toContain(EXPOSED);
  });

  test.each([
    `\${PORT:-11434:11434}`,
    `\${PORT:-0.0.0.0:11434}:11434`,
    `\${PORT:-11434}:11434`,
  ])("the port %s is on every address", (port) => {
    expect(rulesOf("ports", port)).toContain(EXPOSED);
  });

  test.each([
    [
      `\${SOCK:-/var/run/docker.sock:/var/run/docker.sock}`,
      "no-docker-socket-mount",
    ],
    [`\${SOCK-/var/run/docker.sock:/x.sock}:ro`, "no-docker-socket-mount"],
    [`\${ROOT:-/:/host:ro}`, "no-broad-bind-mount"],
  ])("the volume %s mounts a path of the host", (volume, rule) => {
    expect(rulesOf("volumes", volume)).toContain(rule);
  });

  test("a default that is a Windows path stays one part", () => {
    expect(rulesOf("volumes", `\${ROOT:-C:\\}:/host`)).toContain(
      "no-broad-bind-mount"
    );
    expect(rulesOf("volumes", `C\${A:-:\${B-\\}}:/host`)).toContain(
      "no-broad-bind-mount"
    );
  });

  test.each([
    ["ports", `\${PWD:-127.0.0.1:8080}:11434`, EXPOSED],
    ["volumes", `\${HOME:-/x:y}:/h`, "no-broad-bind-mount"],
    ["volumes", `\${HOME-/x:y}:/h`, "no-broad-bind-mount"],
    ["volumes", `\${HOME:-/root}:/h`, "no-broad-bind-mount"],
    ["volumes", `\${A:-\${HOME:-/x:y}:/h}`, "no-broad-bind-mount"],
    ["volumes", "~:/h", "no-broad-bind-mount"],
  ])(
    "a default of a set variable never counts, in %s: %s",
    (key, entry, rule) => {
      expect(rulesOf(key, entry)).toContain(rule);
    }
  );

  // The value of the variable can hold a colon as well.
  test.each([
    `\${B:-\${A:+x}0.0.0.0:8080:80}`,
    `0.0.0.0\${B:-:8080}\${A:+:80}`,
    `\${B:-127.0.0.1:8080}\${A}:80`,
    `\${B:-127.0.0.1:8080}:\${A:?set it}`,
  ])("the port %s may be on every address", (port) => {
    expect(rulesOf("ports", port)).toContain(EXPOSED);
  });
});

const PARTS = ["127.0.0.1", "0.0.0.0", "[::1]", "8080", "80", ":", ":", ""];
const SEED = 20_261_228;
const ENTRIES = 1000;

test("a port says the same with its defaults filled in by hand", () => {
  const random = createRandom(SEED);

  const pick = (values: readonly string[]) =>
    values[Math.floor(random() * values.length)] ?? "";

  const write = () => pick(PARTS) + pick(PARTS) + pick(PARTS);

  for (let index = 0; index < ENTRIES; index += 1) {
    const [before, first, inner, last, after] = Array.from(
      { length: 5 },
      write
    );

    const operator = pick([":-", "-"]);

    const written = `${before}\${A${operator}${first}\${B:-${inner}}${last}}${after}`;
    const filled = [before, first, inner, last, after].join("");

    expect([written, ...rulesOf("ports", written)]).toEqual([
      written,
      ...rulesOf("ports", filled),
    ]);
  }
});

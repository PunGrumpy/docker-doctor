import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
  runComposeFiles,
} from "../src/index";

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
  });
});

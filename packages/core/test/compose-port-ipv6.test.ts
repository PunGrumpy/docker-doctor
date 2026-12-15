import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  parseCompose,
} from "../src/parsers/compose-parser";
import { noExposedUnauthenticatedService } from "../src/rules/compose-ports";
import { noDockerSocketMount } from "../src/rules/compose-security";

const FILE = "compose.yaml";

const checkOllama = (port: string) => {
  const source = `services:
  ollama:
    image: ollama/ollama:0.12.3
    ports:
      - "${port}"
`;

  return noExposedUnauthenticatedService.check(
    parseCompose(source, FILE),
    FILE,
    { locate: createComposeLocator(source) }
  );
};

const checkSocketProxy = (address: string) => {
  const source = `services:
  docker-proxy:
    image: tecnativa/docker-socket-proxy:0.3.0
    environment:
      CONTAINERS: 1
      POST: 0
    ports:
      - "${address}:2375:2375"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
`;

  return noDockerSocketMount.check(parseCompose(source, FILE), FILE, {
    locate: createComposeLocator(source),
  });
};

describe("the host address of a short-syntax port", () => {
  test.each([
    "::1:11434:11434",
    "fe80::1:11434:11434",
    "::ffff:127.0.0.1:11434:11434",
    "[::1]:11434:11434",
    "127.0.0.1::11434",
    "127.0.0.1:11434:11434/tcp",
    `\${IP:-127.0.0.1}:11434:11434`,
    `\${IP:-::1}:11434:11434`,
    `\${IP}:11434:11434`,
  ])("does not report %s", (port) => {
    expect(checkOllama(port)).toHaveLength(0);
  });

  test.each([
    ":::11434:11434",
    "::0:11434:11434",
    "[::0]:11434:11434",
    "0:0:0:0:0:0:0:0:11434:11434",
    "::ffff:0.0.0.0:11434:11434",
    "[::]:11434:11434",
    "0.0.0.0:11434:11434",
    "11434:11434",
    "11434",
    ":11434:11434",
    `\${IP:-0.0.0.0}:11434:11434`,
    `\${IP:-::}:11434:11434`,
  ])("reports %s", (port) => {
    const diagnostics = checkOllama(port);

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].line).toBe(5);
  });

  test("accepts a read-only socket proxy on an unbracketed ::1", () => {
    expect(checkSocketProxy("::1")).toHaveLength(0);
  });

  test("reports a read-only socket proxy on an unbracketed ::", () => {
    const diagnostics = checkSocketProxy("::");

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain(
      "publishes its port on every interface"
    );
  });
});

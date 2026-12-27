import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
  runComposeFiles,
} from "../src/index";
import { leastCpuMilliseconds } from "./cpu-time";

const FILE = "compose.yaml";
const RULE = "docker-doctor/no-docker-socket-mount";

const socketLines = (source: string) =>
  [
    ...runComposeFiles([
      {
        compose: readComposeFile(source, FILE),
        file: FILE,
        locate: createComposeLocator(source),
      },
    ]).values(),
  ].flatMap((diagnostics) =>
    diagnostics.flatMap(({ line, rule }) => (rule === RULE ? [line] : []))
  );

const COUNT = 2000;
const LIMIT_MS = 10_000;
const SOCKET = "/var/run/docker.sock:/var/run/docker.sock:ro";

// A proxy that keeps the exemption. The next service starts on line 7.
const PROXY = `services:
  proxy:
    image: tecnativa/docker-socket-proxy:0.3.0
    container_name: socket-proxy
    volumes:
      - ${SOCKET}
`;

const withStep = (image: string) =>
  `${PROXY}    pre_start:
      - ${image}command: [sh, -c, ./warm.sh]
`;

// Each service takes the mounts of the next one, and the last of the proxy.
const CHAIN = Array.from({ length: COUNT }, (_, index) => {
  const source = index === COUNT - 1 ? "proxy" : `s${index + 1}`;

  return `  s${index}: { image: "a:1", volumes_from: [${source}] }\n`;
}).join("");

describe("the mounts of a read-only socket proxy", () => {
  test("the proxy alone is not reported", () => {
    expect(socketLines(PROXY)).toEqual([]);
  });

  test.each([
    "proxy",
    "proxy:ro",
    "proxy:rw",
    "container:socket-proxy",
    "container:socket-proxy:ro",
    `\${FROM:-proxy}`,
  ])("volumes_from %s hands them to another service", (entry) => {
    expect(
      socketLines(`${PROXY}  app:
    image: ghcr.io/acme/app:1.4.2
    volumes_from:
      - "${entry}"
`)
    ).toEqual([10]);
  });

  test("they pass through a chain of services, and a loop ends", () => {
    expect(
      socketLines(`${PROXY}  a: { image: "a:1", volumes_from: [b] }
  b: { image: "b:1", volumes_from: [c, a] }
  c: { image: "c:1", volumes_from: [proxy] }
  d: { image: "d:1", volumes_from: [other] }
  other: { image: "e:1" }
`)
    ).toEqual([7, 8, 9]);
  });

  test("a second read-only proxy may take them", () => {
    expect(
      socketLines(`${PROXY}  second:
    image: wollomatic/socket-proxy:1.6.0
    volumes_from: [proxy]
`)
    ).toEqual([]);
  });

  test("a pre_start step with another image gets them", () => {
    expect(socketLines(withStep("image: alpine:3.20\n        "))).toEqual([8]);
    expect(socketLines(withStep(""))).toEqual([]);
  });

  test("a socket that comes from a secret passes on too", () => {
    expect(
      socketLines(`secrets: { engine: { file: /var/run/docker.sock } }
services:
  proxy:
    image: tecnativa/docker-socket-proxy:0.3.0
    secrets: [{ source: engine, target: /var/run/docker.sock }]
  app: { image: "a:1", volumes_from: [proxy] }
`)
    ).toEqual([6]);
  });

  test("volumes_from another service is not reported", () => {
    expect(
      socketLines(`${PROXY}  store: { image: "s:1", volumes: ["data:/data"] }
  app: { image: "a:1", volumes_from: ["store:ro", missing] }
`)
    ).toEqual([]);
  });

  test("two thousand services in one chain are read in linear time", () => {
    let lines: unknown[] = [];

    const elapsed = leastCpuMilliseconds(() => {
      lines = socketLines(PROXY + CHAIN);
    }, LIMIT_MS);

    expect(lines).toHaveLength(COUNT);
    expect(elapsed).toBeLessThan(LIMIT_MS);
  }, 60_000);
});

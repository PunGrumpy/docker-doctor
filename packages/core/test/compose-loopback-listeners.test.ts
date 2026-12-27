import { describe, expect, test } from "bun:test";

import { noExposedUnauthenticatedService } from "../src/rules/compose-ports";
import type { ComposeMapping, ComposeValue } from "../src/types/index";

const PORTS = ["11434:11434"];

const findings = (
  config: ComposeMapping,
  networks: ComposeMapping = {}
): number =>
  noExposedUnauthenticatedService.check(
    {
      networks,
      services: { llm: { image: "ollama/ollama:0.12.3", ...config } },
    },
    "compose.yaml"
  ).length;

const binding = (address: ComposeValue): ComposeMapping => ({
  driver_opts: { "com.docker.network.bridge.host_binding_ipv4": address },
});

describe("the address that a network binds ports to", () => {
  const LOCAL = ["127.0.0.1", "192.0.2.7", `\${BIND:-127.0.0.1}`, `\${BIND}`];

  test.each(LOCAL)("%p closes a port without an address", (address) => {
    for (const ports of [PORTS, [11_434], [{ target: 11_434 }]]) {
      const networks = { default: binding(address), local: binding(address) };

      expect(findings({ ports }, networks)).toBe(0);
      expect(findings({ networks: ["local"], ports }, networks)).toBe(0);
      expect(findings({ networks: { local: null }, ports }, networks)).toBe(0);
    }
  });

  test.each(["0.0.0.0", "", `\${BIND:-0.0.0.0}`, null])(
    "%p leaves it open",
    (address) => {
      expect(findings({ ports: PORTS }, { default: binding(address) })).toBe(1);
    }
  );

  test("an address on the port wins", () => {
    const networks = { default: binding("127.0.0.1") };

    expect(findings({ ports: ["0.0.0.0:11434:11434"] }, networks)).toBe(1);
    expect(
      findings({ ports: [{ host_ip: "0.0.0.0", target: 11_434 }] }, networks)
    ).toBe(1);
  });

  test("every network of the service has to name one", () => {
    const networks = { local: binding("127.0.0.1"), web: {} };

    expect(
      findings({ networks: ["web", "local"], ports: PORTS }, networks)
    ).toBe(1);
    expect(
      findings({ networks: ["local", "web"], ports: PORTS }, networks)
    ).toBe(1);
    expect(findings({ ports: PORTS }, networks)).toBe(1);
  });
});

describe("OLLAMA_HOST", () => {
  const reach: ComposeMapping[] = [{ network_mode: "host" }, { ports: PORTS }];

  const withHost = (address: string) =>
    reach.flatMap((config) => [
      findings({ ...config, environment: { OLLAMA_HOST: address } }),
      findings({ ...config, environment: [`OLLAMA_HOST=${address}`] }),
    ]);

  test.each([
    "127.0.0.1",
    "127.0.0.1:11434",
    "127.1.2.3:8080",
    "localhost",
    "LOCALHOST:11434",
    "http://127.0.0.1:11434",
    "http://localhost/",
    "[::1]:11434",
    "::1",
    `\${OLLAMA_HOST:-127.0.0.1:11434}`,
    '"127.0.0.1"',
  ])("%p is reached from the host only", (address) => {
    expect(withHost(address)).toEqual([0, 0, 0, 0]);
  });

  test.each([
    "0.0.0.0",
    "0.0.0.0:11434",
    ":11434",
    "",
    "https://0.0.0.0:11434",
    "127.0.0.1.example.com",
    "localhost.example.com",
    "::",
    `\${OLLAMA_HOST:-0.0.0.0}`,
    `\${OLLAMA_HOST}`,
  ])("%p is not known to be closed", (address) => {
    expect(withHost(address)).toEqual([1, 1, 1, 1]);
  });
});

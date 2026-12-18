import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  parseCompose,
} from "../src/parsers/compose-parser";
import { noExposedUnauthenticatedService } from "../src/rules/compose-ports";

const FILE = "compose.yaml";

const check = (source: string) =>
  noExposedUnauthenticatedService.check(parseCompose(source, FILE), FILE, {
    locate: createComposeLocator(source),
  });

const behindGateway = (gateway: string) =>
  check(`services:
  gateway:
    image: qmcgaw/gluetun:v3.40
${gateway}
  ollama:
    image: ollama/ollama:0.12.3
    network_mode: service:gateway
`);

describe("no-exposed-unauthenticated-service and network_mode: service", () => {
  test("reports a service published through the service whose network it shares", () => {
    const diags = behindGateway('    ports: ["11434:11434"]');

    expect(diags).toHaveLength(1);
    expect(diags[0].message).toBe(
      "Service 'ollama' shares the network of service 'gateway', which publishes Ollama on all interfaces, and Ollama has no authentication here. Anyone who can reach this host can use it."
    );
    expect(diags[0].line).toBe(7);
  });

  test("does not report when the gateway binds to loopback", () => {
    expect(behindGateway('    ports: ["127.0.0.1:11434:11434"]')).toEqual([]);
  });

  test("does not report when the gateway publishes nothing", () => {
    expect(behindGateway("    restart: unless-stopped")).toEqual([]);
  });

  test("reports any port the gateway publishes, as for the service's own ports", () => {
    expect(behindGateway('    ports: ["8080:8080"]')).toHaveLength(1);
  });

  test("reports a gateway on the host network", () => {
    const diags = behindGateway("    network_mode: host");

    expect(diags).toHaveLength(1);
    expect(diags[0].message).toContain("service 'gateway'");
    expect(diags[0].line).toBe(7);
  });

  test("does not report or throw for a service that is not in the file", () => {
    expect(
      check(`services:
  ollama:
    image: ollama/ollama:0.12.3
    network_mode: service:missing
`)
    ).toEqual([]);
  });

  test("follows a chain of shared networks to the service that publishes", () => {
    const diags = check(`services:
  ollama:
    image: ollama/ollama:0.12.3
    network_mode: service:vpn
  vpn:
    image: qmcgaw/gluetun:v3.40
    network_mode: service:edge
  edge:
    image: nginx:1.29
    ports: ["11434:11434"]
`);

    expect(diags).toHaveLength(1);
    expect(diags[0].message).toContain("service 'edge'");
    expect(diags[0].line).toBe(4);
  });

  test("stops on a loop of shared networks", () => {
    expect(
      check(`services:
  ollama:
    image: ollama/ollama:0.12.3
    network_mode: service:a
  a:
    image: alpine:3.22
    network_mode: service:b
  b:
    image: alpine:3.22
    network_mode: service:a
`)
    ).toEqual([]);
  });

  test("reads the shared service from the whole project", () => {
    const source = `services:
  ollama:
    image: ollama/ollama:0.12.3
    network_mode: service:gateway
`;

    const diags = noExposedUnauthenticatedService.check(
      parseCompose(source, FILE),
      FILE,
      {
        locate: createComposeLocator(source),
        project: parseCompose(
          `${source}  gateway:\n    image: qmcgaw/gluetun:v3.40\n    ports: ["11434:11434"]\n`,
          FILE
        ),
      }
    );

    expect(diags).toHaveLength(1);
    expect(diags[0].line).toBe(4);
  });
});

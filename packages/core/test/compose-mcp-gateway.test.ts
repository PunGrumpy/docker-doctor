import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  parseCompose,
} from "../src/parsers/compose-parser";
import {
  noDockerSocketMount,
  noWeakenedMcpGateway,
} from "../src/rules/compose-security";

const FILE = "compose.yaml";

const check = (source: string) =>
  noWeakenedMcpGateway.check(parseCompose(source, FILE), FILE, {
    locate: createComposeLocator(source),
  });

const socketHelp = (source: string) =>
  noDockerSocketMount
    .check(parseCompose(source, FILE), FILE)
    .map(({ help }) => help);

const gatewayWith = (command: string, image = "docker/mcp-gateway:v0.43.1") =>
  `services:
  gateway:
    image: ${image}
    command: ${command}
`;

describe("no-weakened-mcp-gateway", () => {
  test("reports each protection turned off, at the command", () => {
    const diags = check(`services:
  gateway:
    image: docker/mcp-gateway:v0.43.1
    command:
      - --transport=streaming
      - --verify-signatures=false
      - --block-secrets=false
`);

    expect(diags.map(({ message }) => message)).toEqual([
      "Service 'gateway' starts the MCP gateway with --verify-signatures turned off, so the gateway pulls and runs Docker MCP images from the `mcp/` namespace without verifying their signatures.",
      "Service 'gateway' starts the MCP gateway with --block-secrets turned off, so the gateway no longer scans tool-call arguments and responses for secrets.",
    ]);
    expect(diags.map(({ line }) => line)).toEqual([4, 4]);
  });

  test.each([
    "--block-secrets=0",
    "--block-secrets=f",
    "--block-secrets=FALSE",
    "--block-secrets=False",
    '"--port=8811 --block-secrets=false"',
    '["--block-secrets=false"]',
  ])("reads %s as turned off", (command) => {
    expect(check(gatewayWith(command))).toHaveLength(1);
  });

  test.each([
    "--block-secrets",
    "--block-secrets=true",
    // pflag reads `--flag false` as the bare flag plus an argument.
    '["--block-secrets", "false"]',
    // The last occurrence wins.
    '["--block-secrets=false", "--block-secrets=true"]',
    "--allow-unauthenticated",
  ])("does not report %s", (command) => {
    expect(check(gatewayWith(command))).toHaveLength(0);
  });

  test("reports a protection turned off in entrypoint, at the entrypoint", () => {
    const diags = check(`services:
  gateway:
    image: docker/mcp-gateway:v0.43.1
    entrypoint: ["/docker-mcp", "gateway", "run", "--block-secrets=false"]
    command: --transport=streaming
`);

    expect(diags).toHaveLength(1);
    expect(diags[0].line).toBe(4);
  });

  test("splits an entrypoint string like a command", () => {
    expect(
      check(`services:
  gateway:
    image: docker/mcp-gateway:v0.43.1
    entrypoint: /docker-mcp gateway run --verify-signatures=0
`)
    ).toHaveLength(1);
  });

  test("lets command override entrypoint, since Compose runs entrypoint then command", () => {
    expect(
      check(`services:
  gateway:
    image: docker/mcp-gateway:v0.43.1
    entrypoint: /docker-mcp gateway run --block-secrets=false
    command: --block-secrets=true
`)
    ).toHaveLength(0);
  });

  test("reports the gateway image from another registry", () => {
    expect(
      check(
        gatewayWith(
          "--verify-signatures=false",
          "docker.io/docker/mcp-gateway:latest"
        )
      )
    ).toHaveLength(1);
  });

  test("does not report another image with the same flags", () => {
    expect(
      check(gatewayWith("--verify-signatures=false", "my-gateway:1.0"))
    ).toHaveLength(0);
  });

  test("does not report a service built from source", () => {
    expect(
      check(`services:
  gateway:
    build: .
    image: docker/mcp-gateway:dev
    command: --verify-signatures=false
`)
    ).toHaveLength(0);
  });
});

describe("no-docker-socket-mount on the MCP gateway", () => {
  test("points a gateway with the socket at static mode", () => {
    const helps = socketHelp(`services:
  gateway:
    image: docker/mcp-gateway:v0.43.1
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
  api-socket:
    image: docker/mcp-gateway:v0.43.1
    use_api_socket: true
`);

    expect(helps).toHaveLength(2);

    for (const help of helps) {
      expect(help).toContain("read-only socket proxy cannot serve it");
      expect(help).toContain("--static=true");
      expect(help).toContain("experimental");
    }
  });

  test("keeps the socket proxy advice for any other service", () => {
    expect(
      socketHelp(`services:
  agent:
    image: my-agent:1.2.0
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
`)
    ).toEqual([noDockerSocketMount.help]);
  });
});

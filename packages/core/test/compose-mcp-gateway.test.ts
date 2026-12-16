import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  parseCompose,
  readComposeFile,
} from "../src/parsers/compose-parser";
import {
  noDockerSocketMount,
  noWeakenedMcpGateway,
} from "../src/rules/compose-security";
import { runComposeFiles } from "../src/runners/compose-runner";

const FILE = "compose.yaml";
const OVERRIDE = "compose.override.yaml";

const check = (source: string) =>
  noWeakenedMcpGateway.check(parseCompose(source, FILE), FILE, {
    locate: createComposeLocator(source),
  });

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
    diagnostics.flatMap(({ line, rule }) =>
      rule === noWeakenedMcpGateway.key ? [`${file}:${line}`] : []
    )
  );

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

const gatewayWithEnvironment = (
  environment: string,
  image = "docker/mcp-gateway:v0.43.1"
) =>
  `services:
  gateway:
    image: ${image}
    environment: ${environment}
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

  test("reports the insecure remote URL opt-out, at the variable", () => {
    const diags = check(`services:
  gateway:
    image: docker/mcp-gateway:v0.43.1
    command: --transport=streaming
    environment:
      - DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS=1
`);

    expect(diags.map(({ message }) => message)).toEqual([
      "Service 'gateway' starts the MCP gateway with DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS turned on, so the gateway lets remote MCP URLs use plain HTTP and reach loopback, private and cloud metadata addresses.",
    ]);
    expect(diags.map(({ line }) => line)).toEqual([6]);
  });

  test.each([
    "[DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS=true]",
    "[DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS=TRUE]",
    "{ DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS: 1 }",
    '{ DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS: "1" }',
    "{ DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS: true }",
    "{ DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS: True }",
  ])("reads environment %s as the opt-out", (environment) => {
    expect(check(gatewayWithEnvironment(environment))).toHaveLength(1);
  });

  test.each([
    "[DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS=0]",
    // The gateway accepts only "1" and "true".
    "[DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS=yes]",
    "{ DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS: false }",
    // The host value passes through, so the file does not decide it.
    "[DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS]",
    "{ MCP_GATEWAY_AUTH_TOKEN: secret }",
  ])("does not report environment %s", (environment) => {
    expect(check(gatewayWithEnvironment(environment))).toHaveLength(0);
  });

  test("does not report the opt-out on another image", () => {
    expect(
      check(
        gatewayWithEnvironment(
          "[DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS=1]",
          "my-gateway:1.0"
        )
      )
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

describe("no-weakened-mcp-gateway with an override file", () => {
  const BASE_GATEWAY = `services:
  gateway:
    image: docker/mcp-gateway:v2
    command: ["--transport=sse"]
`;

  test("reports what the override turns off on the base's gateway", () => {
    expect(
      scan({
        [FILE]: BASE_GATEWAY,
        [OVERRIDE]: `services:
  gateway:
    command: ["--transport=sse", "--verify-signatures=false", "--block-secrets=false"]
    environment:
      DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS: "1"
`,
      })
    ).toEqual([`${OVERRIDE}:3`, `${OVERRIDE}:3`, `${OVERRIDE}:5`]);
  });

  test("reports the opt-out the override sets in the list form", () => {
    expect(
      scan({
        [FILE]: `${BASE_GATEWAY}    environment:
      MCP_GATEWAY_PORT: "8811"
`,
        [OVERRIDE]: `services:
  gateway:
    environment:
      - LOG_LEVEL=debug
      - DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS=1
`,
      })
    ).toEqual([`${OVERRIDE}:5`]);
  });

  test("does not report a command the override replaces", () => {
    expect(
      scan({
        [FILE]: `services:
  gateway:
    image: docker/mcp-gateway:v2
    command: ["--transport=sse", "--verify-signatures=false"]
`,
        [OVERRIDE]: `services:
  gateway:
    command: ["--transport=sse"]
`,
      })
    ).toEqual([]);
  });

  test("keeps the opt-out the base sets on the base", () => {
    expect(
      scan({
        [FILE]: `${BASE_GATEWAY}    environment:
      - DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS=1
`,
        [OVERRIDE]: `services:
  gateway:
    environment:
      LOG_LEVEL: debug
`,
      })
    ).toEqual([`${FILE}:6`]);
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

import { describe, expect, test } from "bun:test";

import { noExposedUnauthenticatedService } from "../src/rules/compose-ports";
import { noWeakenedMcpGateway } from "../src/rules/compose-security";
import type { ComposeMapping, ComposeValue } from "../src/types/index";

const FILE = "compose.yaml";

const weakened = (config: ComposeMapping) => {
  const keys: ComposeValue[] = [];

  noWeakenedMcpGateway.check(
    { services: { mcp: { image: "docker/mcp-gateway:v0.43.1", ...config } } },
    FILE,
    {
      locate: (path) => {
        keys.push(path.slice(2).join("."));

        return 1;
      },
    }
  );

  return keys;
};

const isExposed = (config: ComposeMapping) =>
  noExposedUnauthenticatedService.check(
    {
      services: {
        mcp: {
          image: "docker/mcp-gateway:v0.43.1",
          ports: ["8811:8811"],
          ...config,
        },
      },
    },
    FILE
  ).length > 0;

// Each way a file can hand the gateway one flag.
const spellings = (name: string, value: string): ComposeMapping[] => {
  const flag = `${name}=${value}`;
  const script = `exec /docker-mcp gateway run ${flag}`;

  return [
    { command: [flag] },
    { command: `--servers=fetch ${flag}` },
    { command: `--servers=fetch '${flag}'` },
    { command: `--servers=fetch "${flag}"` },
    { command: `--servers=fetch ${name}\\=${value}` },
    { command: `--servers=fetch\n${name}="${value}"` },
    { command: [`${name}=\${VALUE:-${value}}`] },
    { command: `${name}=\${VALUE-${value}}` },
    { command: [`\${FLAG:-${flag}}`] },
    { command: ["sh", "-c", script] },
    { command: `/bin/sh -ec '${script}'` },
    { command: ["bash", "-c", `set -e; ${script} && true`] },
    { command: [script], entrypoint: ["sh", "-c"] },
  ];
};

describe("a flag of the MCP gateway, however it is written", () => {
  test.each(
    ["--verify-signatures", "--block-secrets"].flatMap((name) =>
      spellings(name, "false").map((config) => ({ config }))
    )
  )("$config turns a protection off", ({ config }) => {
    expect(weakened(config)).toEqual(["command"]);
  });

  test.each(
    spellings("--verify-signatures", "true").map((config) => ({ config }))
  )("$config leaves it on", ({ config }) => {
    expect(weakened(config)).toEqual([]);
  });

  test.each(
    spellings("--allow-unauthenticated", "true").map((config) => ({ config }))
  )("$config opens the gateway", ({ config }) => {
    expect(isExposed(config)).toBe(true);
  });

  test("an entrypoint is named as the place of its own flag", () => {
    expect(
      weakened({
        entrypoint: ["sh", "-c", "/docker-mcp --verify-signatures=false"],
      })
    ).toEqual(["entrypoint"]);
  });

  test.each<ComposeMapping>([
    { command: [`--verify-signatures=\${VERIFY}`] },
    { command: `--verify-signatures=\${VERIFY:?set it}` },
    { command: ["sh", "-c", "run --verify-signatures=$$VERIFY"] },
    { command: ["sh", "-c", "# --verify-signatures=false\nrun"] },
    { command: ["sh", "-c", "echo 'not --verify-signatures=false'"] },
  ])("%j is unknown or no flag", (config) => {
    expect(weakened(config)).toEqual([]);
  });
});

describe("DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS", () => {
  const NAME = "DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS";

  const both = (value: string): ComposeMapping[] => [
    { environment: { [NAME]: value } },
    { environment: [`${NAME}=${value}`] },
  ];

  test.each([`\${ALLOW:-1}`, `\${ALLOW-true}`, "TRUE", "1"])(
    "%s allows them",
    (value) => {
      for (const config of both(value)) {
        expect(weakened(config)).toEqual([`environment.${NAME}`]);
      }
    }
  );

  test.each([`\${ALLOW:-0}`, `\${ALLOW}`, `\${ALLOW:-}`, "yes"])(
    "%s does not",
    (value) => {
      for (const config of both(value)) {
        expect(weakened(config)).toEqual([]);
      }
    }
  );
});

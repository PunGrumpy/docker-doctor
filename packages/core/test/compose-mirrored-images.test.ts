import { describe, expect, test } from "bun:test";

import { noExposedUnauthenticatedService } from "../src/rules/compose-ports";
import { noWeakenedMcpGateway } from "../src/rules/compose-security";

const FILE = "compose.yaml";

const service = (image: string) => ({
  services: {
    app: {
      command: ["--verify-signatures=false", "--allow-unauthenticated"],
      environment: { WEBUI_AUTH: "false" },
      image: `${image}:1.0.0`,
      ports: ["8080:8080"],
    },
  },
});

const exposed = (image: string): number =>
  noExposedUnauthenticatedService.check(service(image), FILE).length;

const weakened = (image: string): number =>
  noWeakenedMcpGateway.check(service(image), FILE).length;

const REPOSITORIES = [
  "ollama/ollama",
  "qdrant/qdrant",
  "docker/mcp-gateway",
  "docker/model-runner",
  "open-webui/open-webui",
  "openwebui/open-webui",
];

const MIRRORS = [
  "",
  "docker.io/",
  "ghcr.io/",
  "registry.example.com/",
  "registry.example.com/docker-hub/",
  "registry.example.com:5000/a/b/",
  "localhost/proxy/",
  "123456789012.dkr.ecr.eu-west-1.amazonaws.com/docker-hub/",
];

describe.each(REPOSITORIES)("%s", (repository) => {
  test.each(MIRRORS)("is known below '%s'", (mirror) => {
    expect(exposed(mirror + repository)).toBe(1);
    expect(weakened(mirror + repository)).toBe(
      repository === "docker/mcp-gateway" ? 1 : 0
    );
  });

  test.each([
    `${repository}-proxy`,
    `acme/${repository}`,
    `registry.example.com/acme${repository}`,
    `registry.example.com/${repository}/tools`,
    `registry.example.com/${repository.split("/")[1]}`,
  ])("is not %s", (image) => {
    expect(exposed(image)).toBe(0);
    expect(weakened(image)).toBe(0);
  });
});

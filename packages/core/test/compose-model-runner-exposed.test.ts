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

describe("no-exposed-unauthenticated-service and Docker Model Runner", () => {
  test("reports Model Runner published on all interfaces", () => {
    const diags = check(`services:
  model-runner:
    image: docker/model-runner:v1.0.6
    ports:
      - "12434:12434"
`);

    expect(diags).toHaveLength(1);
    expect(diags[0].message).toBe(
      "Service 'model-runner' publishes Docker Model Runner on all interfaces, and Docker Model Runner has no authentication here. Anyone who can reach this host can use it."
    );
    expect(diags[0].line).toBe(5);
  });

  test("does not report Model Runner bound to loopback", () => {
    const diags = check(`services:
  model-runner:
    image: docker/model-runner:v1.0.6
    ports:
      - "127.0.0.1:12434:12434"
`);

    expect(diags).toHaveLength(0);
  });

  test("does not report Model Runner with no published port", () => {
    const diags = check(`services:
  model-runner:
    image: docker/model-runner:v1.0.6
`);

    expect(diags).toHaveLength(0);
  });

  test("reports Model Runner on the host network", () => {
    const diags = check(`services:
  model-runner:
    image: docker/model-runner:v1.0.6
    network_mode: host
`);

    expect(diags).toHaveLength(1);
    expect(diags[0].message).toContain("Docker Model Runner");
  });

  test("does not report a built service tagged with the Model Runner name", () => {
    const diags = check(`services:
  model-runner:
    build: .
    image: docker/model-runner:v1.0.6
    ports:
      - "12434:12434"
`);

    expect(diags).toHaveLength(0);
  });
});

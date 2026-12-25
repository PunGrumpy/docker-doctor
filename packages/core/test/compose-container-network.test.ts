import { expect, test } from "bun:test";

import { noExposedUnauthenticatedService } from "../src/rules/compose-ports";
import type { ComposeMapping } from "../src/types/index";

const findings = (services: ComposeMapping): string[] =>
  noExposedUnauthenticatedService
    .check({ services }, "compose.yaml")
    .map(({ message }) => message.split(",", 1)[0] ?? "");

const ollama = (mode: string): ComposeMapping => ({
  image: "ollama/ollama:0.12.3",
  network_mode: mode,
});

const PORTS = { ports: ["11434:11434"] };
const SHARED = "Service 'llm' shares the network of service 'front'";

test.each([
  ["container:edge", "edge"],
  [`container:\${EDGE:-edge}`, "edge"],
  ["container:edge", `\${EDGE:-edge}`],
])("%s joins the service whose container_name is %s", (mode, container) => {
  const front = { container_name: container };

  expect(
    findings({ front: { ...front, ...PORTS }, llm: ollama(mode) })
  ).toEqual([SHARED]);
  expect(findings({ front, llm: ollama(mode) })).toEqual([]);
});

test("a chain is followed through both forms", () => {
  expect(
    findings({
      front: { container_name: "edge", ...PORTS },
      llm: ollama("service:middle"),
      middle: { network_mode: "container:edge" },
    })
  ).toEqual([SHARED]);
});

test.each(["container:front", "container:other", `container:\${EDGE}`])(
  "%s names no container of the file",
  (mode) => {
    const front = { container_name: "edge", ...PORTS };

    expect(findings({ front, llm: ollama(mode) })).toEqual([]);
  }
);

test("a container that joins itself ends the walk", () => {
  expect(
    findings({ llm: { ...ollama("container:llm"), container_name: "llm" } })
  ).toEqual([]);
});

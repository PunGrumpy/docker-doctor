import { describe, expect, test } from "bun:test";

import { noExposedUnauthenticatedService } from "../src/rules/compose-ports";
import type { ComposeMapping } from "../src/types/index";
import { cpuNow } from "./cpu-time";

const COMPOSE = "compose.yaml";
const COUNT = 5000;

// Every service runs Ollama and shares the network of the next one. The last
// one either publishes a port or shares the network of the first.
const ollamaChain = (closesLoop: boolean): ComposeMapping => ({
  services: Object.fromEntries(
    Array.from({ length: COUNT }, (_, index) => {
      const last = index === COUNT - 1;

      const network =
        last && !closesLoop
          ? { ports: ["11434:11434"] }
          : { network_mode: `service:s${(index + 1) % COUNT}` };

      return [`s${index}`, { image: "ollama/ollama:0.12.3", ...network }];
    })
  ),
});

// The bound sits between the two versions on any machine: walking the chain
// again for each service took 8 and 42 seconds, and resolving each service
// once takes under a second, most of it spent redacting 5,000 messages.
const LIMIT_MS = 5000;
const TIMEOUT_MS = 60_000;

const timedCheck = (document: ComposeMapping) => {
  const start = cpuNow();
  const diagnostics = noExposedUnauthenticatedService.check(document, COMPOSE);

  return { diagnostics, elapsed: cpuNow() - start };
};

describe("no-exposed-unauthenticated-service on a hostile network chain", () => {
  test(
    "checks five thousand services that share one published network quickly",
    () => {
      const { diagnostics, elapsed } = timedCheck(ollamaChain(false));

      expect(elapsed).toBeLessThan(LIMIT_MS);
      expect(diagnostics).toHaveLength(COUNT);
    },
    TIMEOUT_MS
  );

  test(
    "checks a loop of five thousand shared networks quickly",
    () => {
      const { diagnostics, elapsed } = timedCheck(ollamaChain(true));

      expect(elapsed).toBeLessThan(LIMIT_MS);
      expect(diagnostics).toEqual([]);
    },
    TIMEOUT_MS
  );
});

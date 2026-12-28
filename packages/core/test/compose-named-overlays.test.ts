import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import type { ComposeSource } from "../src/runners/compose-runner";
import { runComposeFiles } from "../src/runners/compose-runner";

const source = (file: string, content: string): ComposeSource => ({
  compose: readComposeFile(content, file),
  file,
  locate: createComposeLocator(content),
});

const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;

// Each file's findings, as `rule:line`.
const findings = (files: Record<string, string>): Record<string, string[]> => {
  const results = runComposeFiles(
    Object.entries(files).map(([file, content]) => source(file, content))
  );

  return Object.fromEntries(
    [...results].map(([file, diagnostics]) => [
      file,
      diagnostics.map(
        (d) => `${d.rule.replace("docker-doctor/", "")}:${d.line ?? "-"}`
      ),
    ])
  );
};

describe("a compose.<env>.yaml overlay", () => {
  test("reads the models its base defines", () => {
    expect(
      findings({
        "compose.gpu.yaml": lines(
          "services:",
          "  app:",
          "    models:",
          "      llm: {endpoint_var: AI_URL, model_var: AI_MODEL}"
        ),
        "compose.yaml": lines(
          "services:",
          "  app: {image: myorg/app:1.0.0, restart: unless-stopped, mem_limit: 256m, models: [llm]}",
          "models:",
          "  llm: {model: ai/smollm2:360M-Q4_K_M}"
        ),
      })
    ).toEqual({ "compose.gpu.yaml": [], "compose.yaml": [] });
  });

  test("reads the job of its base that it adds to", () => {
    expect(
      findings({
        "compose.prod.yaml": lines(
          "jobs:",
          "  seed: {device_cgroup_rules: ['b 8:* rwm']}"
        ),
        "compose.yaml": lines(
          "jobs:",
          "  seed: {image: myorg/seed:1.0.0, cap_drop: [MKNOD]}"
        ),
      })["compose.prod.yaml"]
    ).toEqual([]);
  });

  test("reports the ports it publishes on the base's services", () => {
    expect(
      findings({
        "compose.prod.yaml": lines(
          "services:",
          "  ollama:",
          '    ports: ["11434:11434"]',
          "  model-runner:",
          '    ports: ["12434:12434"]'
        ),
        "compose.yaml": lines(
          "services:",
          "  ollama: {image: ollama/ollama:0.5.7, restart: unless-stopped, mem_limit: 8g}",
          "  model-runner: {image: docker/model-runner:v1.0.0, restart: unless-stopped, mem_limit: 8g}"
        ),
      })
    ).toEqual({
      "compose.prod.yaml": [
        "no-exposed-unauthenticated-service:3",
        "no-exposed-unauthenticated-service:5",
      ],
      "compose.yaml": [],
    });
  });

  test("still answers for a service only it defines", () => {
    expect(
      findings({
        "compose.prod.yaml": lines(
          "services:",
          "  web:",
          "    environment: {LOG_LEVEL: warn}",
          "  worker:",
          "    image: myorg/worker:1.0.0",
          "    mem_limit: 128m"
        ),
        "compose.yaml": lines(
          "services:",
          "  web: {image: myorg/web:1.0.0, restart: unless-stopped, mem_limit: 128m}"
        ),
      })
    ).toEqual({
      "compose.prod.yaml": ["require-restart-policy:4"],
      "compose.yaml": [],
    });
  });

  test("does not repeat what the base answers for", () => {
    expect(
      findings({
        "compose.prod.yaml": lines(
          "services:",
          "  web:",
          "    environment: {LOG_LEVEL: warn}"
        ),
        "compose.yaml": lines(
          "services:",
          "  web:",
          "    image: myorg/web:1.0.0",
          "    privileged: true"
        ),
      })
    ).toEqual({
      "compose.prod.yaml": [],
      "compose.yaml": [
        "require-resource-limits:2",
        "require-restart-policy:2",
        "no-privileged-service:4",
      ],
    });
  });

  test("is not merged with the default override", () => {
    expect(
      findings({
        "compose.override.yaml": lines(
          "services:",
          "  web:",
          "    privileged: true"
        ),
        "compose.prod.yaml": lines(
          "services:",
          "  web:",
          "    environment: {LOG_LEVEL: warn}"
        ),
        "compose.yaml": lines(
          "services:",
          "  web: {image: myorg/web:1.0.0, restart: unless-stopped, mem_limit: 128m}"
        ),
      })
    ).toEqual({
      "compose.override.yaml": ["no-privileged-service:3"],
      "compose.prod.yaml": [],
      "compose.yaml": [],
    });
  });

  test("is judged alone when it shares no service with the base", () => {
    expect(
      findings({
        "compose.dev.yaml": lines(
          "services:",
          "  tools:",
          "    image: myorg/tools:1.0.0"
        ),
        "compose.yaml": lines(
          "services:",
          "  web: {image: myorg/web:1.0.0, restart: unless-stopped, mem_limit: 128m}"
        ),
      })
    ).toEqual({
      "compose.dev.yaml": [
        "require-resource-limits:2",
        "require-restart-policy:2",
      ],
      "compose.yaml": [],
    });
  });
});

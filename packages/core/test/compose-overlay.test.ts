import { describe, expect, test } from "bun:test";

import {
  overlayCompose,
  pairComposeFiles,
  pairNamedOverlays,
} from "../src/parsers/compose-overlay";
import { readComposeFile } from "../src/parsers/compose-parser";

const overlay = (base: string, override: string) =>
  overlayCompose(
    readComposeFile(base, "compose.yaml"),
    readComposeFile(override, "compose.override.yaml")
  );

describe("pairNamedOverlays", () => {
  test("pairs each environment file with the base Compose prefers", () => {
    expect(
      pairNamedOverlays([
        "compose.yaml",
        "docker-compose.yml",
        "compose.override.yaml",
        "compose.prod.yaml",
        "docker-compose.dev.yml",
        "api/compose.yml",
        "api/compose.gpu.yml",
        "web/compose.prod.yaml",
      ])
    ).toEqual([
      { base: "compose.yaml", overlay: "compose.prod.yaml" },
      { base: "compose.yaml", overlay: "docker-compose.dev.yml" },
      { base: "api/compose.yml", overlay: "api/compose.gpu.yml" },
    ]);
  });
});

describe("pairComposeFiles", () => {
  test("pairs the base and override Compose loads from one directory", () => {
    expect(
      pairComposeFiles([
        "compose.yaml",
        "compose.override.yaml",
        "api/docker-compose.yml",
        "api/docker-compose.override.yml",
        "compose.prod.yaml",
      ])
    ).toEqual([
      { base: "compose.yaml", override: "compose.override.yaml" },
      {
        base: "api/docker-compose.yml",
        override: "api/docker-compose.override.yml",
      },
    ]);
  });

  test("does not pair an override with no base beside it", () => {
    expect(
      pairComposeFiles(["compose.yaml", "dev/compose.override.yaml"])
    ).toEqual([]);
  });

  test("picks the names Compose prefers and warns about the others", () => {
    const warnings: string[] = [];

    const overlays = pairComposeFiles(
      [
        "docker-compose.yml",
        "compose.yaml",
        "docker-compose.override.yml",
        "compose.override.yaml",
      ],
      (message) => {
        warnings.push(message);
      }
    );

    expect(overlays).toEqual([
      { base: "compose.yaml", override: "compose.override.yaml" },
    ]);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("Compose uses compose.yaml");
    expect(warnings[1]).toContain("Compose uses compose.override.yaml");
    expect(warnings[1]).toContain("judges docker-compose.override.yml alone");
  });

  test("prefers compose.override.yml over compose.override.yaml, as Compose does", () => {
    expect(
      pairComposeFiles([
        "compose.yaml",
        "compose.override.yaml",
        "compose.override.yml",
      ])
    ).toEqual([{ base: "compose.yaml", override: "compose.override.yml" }]);
  });

  test("says nothing when each directory has one base and one override", () => {
    const warnings: string[] = [];

    pairComposeFiles(["compose.yaml", "compose.override.yaml"], (message) => {
      warnings.push(message);
    });

    expect(warnings).toEqual([]);
  });
});

describe("overlayCompose", () => {
  test("merges an override's settings into the base service", () => {
    const merged = overlay(
      `services:
  web:
    image: nginx:1.27
    restart: unless-stopped
    deploy:
      resources:
        limits:
          memory: 256M
`,
      `services:
  web:
    restart: always
    deploy:
      resources:
        limits:
          cpus: "0.5"
`
    );

    expect(merged).toEqual({
      services: {
        web: {
          deploy: { resources: { limits: { cpus: "0.5", memory: "256M" } } },
          image: "nginx:1.27",
          restart: "always",
        },
      },
    });
  });

  test("a null in the override keeps the base value", () => {
    const merged = overlay(
      "services:\n  web:\n    restart: always\n",
      "services:\n  web:\n    restart:\n  worker:\n"
    );

    expect(merged).toEqual({
      services: { web: { restart: "always" }, worker: null },
    });
  });

  test("!reset removes the base value", () => {
    const merged = overlay(
      "services:\n  web:\n    image: app:1.0\n    restart: always\n",
      "services:\n  web:\n    restart: !reset null\n"
    );

    expect(merged).toEqual({ services: { web: { image: "app:1.0" } } });
  });

  test("!override replaces the base value instead of merging into it", () => {
    const merged = overlay(
      `services:
  web:
    deploy:
      restart_policy:
        condition: on-failure
      resources:
        limits:
          memory: 256M
`,
      `services:
  web:
    deploy: !override
      replicas: 2
`
    );

    expect(merged).toEqual({ services: { web: { deploy: { replicas: 2 } } } });
  });

  test("!reset through a merge key removes the base value at each service that merges it", () => {
    const merged = overlay(
      `services:
  web:
    image: app:1.0
    restart: always
  api:
    image: app:1.0
    restart: always
`,
      `x-common: &common
  restart: !reset
services:
  web:
    <<: *common
  api:
    <<: *common
`
    );

    expect(merged).toEqual({
      services: { api: { image: "app:1.0" }, web: { image: "app:1.0" } },
      "x-common": {},
    });
  });

  test("!override through a merge key replaces the base value", () => {
    const merged = overlay(
      `services:
  web:
    deploy:
      resources:
        limits:
          memory: 1G
`,
      `x-dev: &dev
  deploy: !override
    replicas: 1
services:
  web:
    <<: *dev
`
    );

    expect(merged).toEqual({
      services: { web: { deploy: { replicas: 1 } } },
      "x-dev": { deploy: { replicas: 1 } },
    });
  });

  test("!reset in an inline merge mapping removes the base value", () => {
    const merged = overlay(
      "services:\n  web:\n    image: app:1.0\n    restart: always\n",
      "services:\n  web:\n    <<: {restart: !reset null}\n"
    );

    expect(merged).toEqual({ services: { web: { image: "app:1.0" } } });
  });

  test("depends_on merges the short and long forms by service", () => {
    const merged = overlay(
      "services:\n  web:\n    depends_on: [db, migrate]\n",
      `services:
  web:
    depends_on:
      migrate:
        condition: service_completed_successfully
`
    );

    expect(merged).toEqual({
      services: {
        web: {
          depends_on: {
            db: { condition: "service_started", required: true },
            migrate: {
              condition: "service_completed_successfully",
              required: true,
            },
          },
        },
      },
    });
  });

  test("service models and top-level models merge by name", () => {
    const merged = overlay(
      "models:\n  llm:\n    model: ai/smollm2:360M\nservices:\n  app:\n    models: [llm]\n",
      "models:\n  embed:\n    model: ai/mxbai:335M\nservices:\n  app:\n    models:\n      embed: {}\n"
    );

    expect(merged).toEqual({
      models: {
        embed: { model: "ai/mxbai:335M" },
        llm: { model: "ai/smollm2:360M" },
      },
      services: { app: { models: { embed: {}, llm: null } } },
    });
  });

  test("an empty override leaves the base as it is", () => {
    const base = "services:\n  web:\n    image: app:1.0\n";

    expect(overlay(base, "")).toEqual({
      services: { web: { image: "app:1.0" } },
    });
  });
});

describe("overlayCompose merges a service as compose-go's override.Merge does", () => {
  test("merges KEY=VALUE lists and mappings by key, in either form", () => {
    const merged = overlay(
      `services:
  web:
    environment:
      LOG_LEVEL: info
      TOKEN: abc
      DEBUG: "1"
    labels:
      - team=core
`,
      `services:
  web:
    environment:
      - LOG_LEVEL=debug
      - DEBUG
    labels:
      tier: web
`
    );

    expect(merged).toEqual({
      services: {
        web: {
          environment: { DEBUG: null, LOG_LEVEL: "debug", TOKEN: "abc" },
          labels: { team: "core", tier: "web" },
        },
      },
    });
  });

  test("replaces command, entrypoint and the healthcheck test", () => {
    const merged = overlay(
      `services:
  web:
    command: ["serve", "--insecure"]
    entrypoint: ["/bin/sh", "-c"]
    healthcheck:
      test: ["CMD", "curl", "-f", "http://localhost"]
      interval: 10s
`,
      `services:
  web:
    command: ["serve"]
    entrypoint: ["/entry"]
    healthcheck:
      test: ["CMD", "true"]
`
    );

    expect(merged).toEqual({
      services: {
        web: {
          command: ["serve"],
          entrypoint: ["/entry"],
          healthcheck: { interval: "10s", test: ["CMD", "true"] },
        },
      },
    });
  });

  test("keeps one volume per target and one entry per port, the override's in the base's place", () => {
    const merged = overlay(
      `services:
  web:
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - data:/data
    ports:
      - "80:80"
`,
      `services:
  web:
    volumes:
      - type: bind
        source: ./fake.sock
        target: /var/run/docker.sock
      - ./logs:/logs
    ports:
      - "80:80"
      - "443:443"
`
    );

    expect(merged).toEqual({
      services: {
        web: {
          ports: ["80:80", "443:443"],
          volumes: [
            {
              source: "./fake.sock",
              target: "/var/run/docker.sock",
              type: "bind",
            },
            "data:/data",
            "./logs:/logs",
          ],
        },
      },
    });
  });

  test("merges depends_on as a mapping unless both sides are lists", () => {
    const merged = overlay(
      `services:
  web:
    depends_on: [db]
  api:
    depends_on: [db]
`,
      `services:
  web:
    depends_on:
      cache:
        condition: service_healthy
  api:
    depends_on: [cache]
`
    );

    expect(merged).toEqual({
      services: {
        api: { depends_on: ["db", "cache"] },
        web: {
          depends_on: {
            cache: { condition: "service_healthy" },
            db: { condition: "service_started", required: true },
          },
        },
      },
    });
  });

  test("reads a string build as its context, and replaces logging that names another driver", () => {
    const merged = overlay(
      `services:
  web:
    build: ./web
    logging:
      driver: json-file
      options:
        max-size: 10m
`,
      `services:
  web:
    build:
      dockerfile: Dockerfile.dev
    logging:
      driver: syslog
`
    );

    expect(merged).toEqual({
      services: {
        web: {
          build: { context: "./web", dockerfile: "Dockerfile.dev" },
          logging: { driver: "syslog" },
        },
      },
    });
  });
});

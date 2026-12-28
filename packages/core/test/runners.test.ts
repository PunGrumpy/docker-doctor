import { describe, test, expect } from "bun:test";

import {
  createComposeLocator,
  parseCompose,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import {
  isAnalyzableCompose,
  isAnalyzableDockerfile,
} from "../src/runners/analyzable";
import {
  runComposeFiles,
  runComposeRules,
} from "../src/runners/compose-runner";
import type { ComposeSource } from "../src/runners/compose-runner";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import type { Diagnostic } from "../src/types/index";

const findByRule = (
  diagnostics: Diagnostic[],
  rule: string
): Diagnostic | undefined => diagnostics.find((d) => d.rule === rule);

describe("runDockerfileRules", () => {
  // No tag on the base image (triggers pin-image-version) and no USER
  // instruction (triggers no-root-user) -- two Security rules firing at
  // once, needed for the precedence tests below.
  const rootDockerfile = parseDockerfile(`
    FROM node
    COPY . .
  `);

  test("no config: reports no-root-user at its default severity", () => {
    const diagnostics = runDockerfileRules(rootDockerfile, "Dockerfile", []);
    const rootUserDiag = findByRule(diagnostics, "docker-doctor/no-root-user");
    expect(rootUserDiag).toBeDefined();
    expect(rootUserDiag?.severity).toBe("warning");
    expect(rootUserDiag?.category).toBe("Security");
  });

  test('rules: { "docker-doctor/no-root-user": "off" } skips that rule, leaves others', () => {
    const diagnostics = runDockerfileRules(rootDockerfile, "Dockerfile", [], {
      "docker-doctor/no-root-user": "off",
    });

    expect(
      diagnostics.some((d) => d.rule === "docker-doctor/no-root-user")
    ).toBe(false);
    expect(
      diagnostics.some((d) => d.rule === "docker-doctor/pin-image-version")
    ).toBe(true);
  });

  test('rules: { "docker-doctor/no-root-user": "error" } overrides its severity', () => {
    const diagnostics = runDockerfileRules(rootDockerfile, "Dockerfile", [], {
      "docker-doctor/no-root-user": "error",
    });

    const rootUserDiag = findByRule(diagnostics, "docker-doctor/no-root-user");
    expect(rootUserDiag?.severity).toBe("error");
  });

  test('categories: { Security: "off" } drops every Security diagnostic', () => {
    const diagnostics = runDockerfileRules(
      rootDockerfile,
      "Dockerfile",
      [],
      undefined,
      { Security: "off" }
    );

    expect(diagnostics.some((d) => d.rule.startsWith("docker-doctor/"))).toBe(
      true
    );
    expect(
      diagnostics.some((d) =>
        [
          "docker-doctor/no-root-user",
          "docker-doctor/pin-image-version",
        ].includes(d.rule)
      )
    ).toBe(false);
  });

  test('categories: { Security: "error" } overrides no-root-user severity', () => {
    const diagnostics = runDockerfileRules(
      rootDockerfile,
      "Dockerfile",
      [],
      undefined,
      { Security: "error" }
    );

    const rootUserDiag = findByRule(diagnostics, "docker-doctor/no-root-user");
    expect(rootUserDiag?.severity).toBe("error");
  });

  test("per-rule severity wins over category severity", () => {
    const diagnostics = runDockerfileRules(
      rootDockerfile,
      "Dockerfile",
      [],
      { "docker-doctor/no-root-user": "info" },
      { Security: "error" }
    );

    const rootUserDiag = findByRule(diagnostics, "docker-doctor/no-root-user");

    const pinVersionDiag = findByRule(
      diagnostics,
      "docker-doctor/pin-image-version"
    );

    expect(rootUserDiag?.severity).toBe("info");
    expect(pinVersionDiag?.severity).toBe("error");
  });

  test("returns nothing for an instruction-free Dockerfile", () => {
    const diagnostics = runDockerfileRules(
      parseDockerfile("# only a comment\n"),
      "Dockerfile",
      []
    );

    expect(diagnostics).toEqual([]);
  });
});

describe("runComposeRules", () => {
  const composeMissingRestart = {
    services: {
      web: { image: "node:22-alpine" },
    },
    version: "3.8",
  };

  test("no config: reports require-restart-policy at its default severity", () => {
    const diagnostics = runComposeRules(composeMissingRestart, "compose.yml");

    const restartDiag = findByRule(
      diagnostics,
      "docker-doctor/require-restart-policy"
    );

    expect(restartDiag).toBeDefined();
    expect(restartDiag?.severity).toBe("warning");
  });

  test("reads the values behind Compose merge tags", () => {
    const source = `services:
  web:
    image: nginx:1.27-alpine
    restart: unless-stopped
    ports: !reset []
    deploy: !override
      resources:
        limits:
          cpus: "0.5"
          memory: 256M
  worker:
    build: .
    restart: unless-stopped
    image: !reset null
`;

    const diagnostics = runComposeRules(
      parseCompose(source, "compose.yml"),
      "compose.yml",
      undefined,
      undefined,
      createComposeLocator(source)
    );

    // web keeps the limits it sets under !override. Only worker has none.
    expect(diagnostics.map((d) => d.rule)).toEqual([
      "docker-doctor/require-resource-limits",
    ]);
    expect(diagnostics[0].message).toContain("'worker'");
    expect(diagnostics[0].line).toBe(11);
  });

  test("an image removed by !reset or emptied by !override is not asked for a tag", () => {
    const source = `services:
  web:
    image: !reset null
  worker:
    image: !override
`;

    const diagnostics = runComposeRules(
      parseCompose(source, "compose.override.yaml"),
      "compose.override.yaml"
    );

    expect(
      findByRule(diagnostics, "docker-doctor/pin-service-image")
    ).toBeUndefined();
  });

  test("forwards a locator so diagnostics carry line numbers", () => {
    const source = 'version: "3.8"\nservices:\n  web:\n    image: node:22\n';

    const diagnostics = runComposeRules(
      parseCompose(source, "compose.yml"),
      "compose.yml",
      undefined,
      undefined,
      createComposeLocator(source)
    );

    const versionDiag = findByRule(diagnostics, "docker-doctor/no-version-key");

    const restartDiag = findByRule(
      diagnostics,
      "docker-doctor/require-restart-policy"
    );

    expect(versionDiag?.line).toBe(1);
    expect(restartDiag?.line).toBe(3);
  });

  test('rules: { "docker-doctor/require-restart-policy": "off" } skips that rule, leaves others', () => {
    const diagnostics = runComposeRules(composeMissingRestart, "compose.yml", {
      "docker-doctor/require-restart-policy": "off",
    });

    expect(
      diagnostics.some((d) => d.rule === "docker-doctor/require-restart-policy")
    ).toBe(false);
    expect(
      diagnostics.some((d) => d.rule === "docker-doctor/no-version-key")
    ).toBe(true);
  });

  test('rules: { "docker-doctor/require-restart-policy": "error" } overrides its severity', () => {
    const diagnostics = runComposeRules(composeMissingRestart, "compose.yml", {
      "docker-doctor/require-restart-policy": "error",
    });

    const restartDiag = findByRule(
      diagnostics,
      "docker-doctor/require-restart-policy"
    );

    expect(restartDiag?.severity).toBe("error");
  });

  test('categories: { Compose: "off" } drops every Compose diagnostic', () => {
    const diagnostics = runComposeRules(
      composeMissingRestart,
      "compose.yml",
      undefined,
      { Compose: "off" }
    );

    expect(diagnostics).toHaveLength(0);
  });

  test('categories: { Compose: "error" } overrides require-restart-policy severity', () => {
    const diagnostics = runComposeRules(
      composeMissingRestart,
      "compose.yml",
      undefined,
      { Compose: "error" }
    );

    const restartDiag = findByRule(
      diagnostics,
      "docker-doctor/require-restart-policy"
    );

    expect(restartDiag?.severity).toBe("error");
  });

  test("per-rule severity wins over category severity", () => {
    const diagnostics = runComposeRules(
      composeMissingRestart,
      "compose.yml",
      { "docker-doctor/require-restart-policy": "info" },
      { Compose: "error" }
    );

    const restartDiag = findByRule(
      diagnostics,
      "docker-doctor/require-restart-policy"
    );

    const versionDiag = findByRule(diagnostics, "docker-doctor/no-version-key");
    expect(restartDiag?.severity).toBe("info");
    expect(versionDiag?.severity).toBe("error");
  });
});

describe("analyzable files", () => {
  const dockerfileCases = [
    { analyzable: false, content: "", name: "an empty Dockerfile" },
    {
      analyzable: false,
      content: "# syntax=docker/dockerfile:1\n# a comment\n",
      name: "a comment-only Dockerfile",
    },
    {
      analyzable: false,
      content: "This is prose about a Dockerfile.\n",
      name: "a file with no instruction lines",
    },
    {
      analyzable: true,
      content: "FROM node:22-slim\nUSER node\n",
      name: "a Dockerfile with instructions",
    },
  ];

  test.each(dockerfileCases)(
    "$name: $analyzable",
    ({ analyzable, content }) => {
      expect(isAnalyzableDockerfile(parseDockerfile(content))).toBe(analyzable);
    }
  );

  const composeCases = [
    { analyzable: false, content: "", name: "an empty file" },
    { analyzable: false, content: "{}\n", name: "an empty mapping" },
    { analyzable: false, content: "- web\n- db\n", name: "a list" },
    { analyzable: false, content: "just text\n", name: "a scalar" },
    {
      analyzable: false,
      content: "services: {}\nnetworks:\n  default: {}\n",
      name: "a mapping with no services",
    },
    {
      analyzable: false,
      content: "services:\n  - web\n",
      name: "services written as a list",
    },
    {
      analyzable: true,
      content: "services:\n  web:\n    image: nginx:1.27\n",
      name: "a file with a service",
    },
    {
      analyzable: true,
      content: "services:\n  web:\n",
      name: "a service with an empty body",
    },
    {
      analyzable: true,
      content: "models:\n  llm:\n    model: ai/smollm2\n",
      name: "a file with only top-level models",
    },
    {
      analyzable: true,
      content: 'version: "3.8"\n',
      name: "a file with only the version key",
    },
  ];

  test.each(composeCases)("$name: $analyzable", ({ analyzable, content }) => {
    expect(isAnalyzableCompose(parseCompose(content, "compose.yaml"))).toBe(
      analyzable
    );
  });

  // The score divides by the number of analyzable files, so a file that
  // is not analyzable must never contribute a finding.
  test("runComposeRules reports nothing for a file that is not analyzable", () => {
    for (const { analyzable, content } of composeCases) {
      if (!analyzable) {
        expect(
          runComposeRules(parseCompose(content, "compose.yaml"), "compose.yaml")
        ).toEqual([]);
      }
    }
  });

  test("a Dockerfile stays analyzable when config turns every rule off", () => {
    const instructions = parseDockerfile("FROM node\n");

    const diagnostics = runDockerfileRules(
      instructions,
      "Dockerfile",
      [],
      {},
      {
        "Best Practices": "off",
        Compose: "off",
        "Image Size": "off",
        Performance: "off",
        Security: "off",
      }
    );

    expect(diagnostics).toEqual([]);
    expect(isAnalyzableDockerfile(instructions)).toBe(true);
  });
});

const source = (file: string, content: string): ComposeSource => ({
  compose: readComposeFile(content, file),
  file,
  locate: createComposeLocator(content),
});

const findingsOf = (
  results: Map<string, Diagnostic[]>,
  file: string
): string[] =>
  (results.get(file) ?? []).map((d) => `${d.rule}:${d.line ?? "-"}`);

const ollamaBase = (extra: string): string => `services:
  ollama:
    image: ollama/ollama:0.5.1
    restart: unless-stopped
    mem_limit: 8g
${extra}`;

describe("runComposeFiles", () => {
  const healthyBase = `services:
  web:
    image: nginx:1.27-alpine
    restart: unless-stopped
    deploy:
      resources:
        limits:
          cpus: "0.5"
          memory: 256M
`;

  // The healthy base and an override that each mount one volume.
  const mounting = (base: string, override: string) =>
    runComposeFiles([
      source("compose.yaml", `${healthyBase}    volumes:\n      - ${base}\n`),
      source(
        "compose.override.yaml",
        `services:\n  web:\n    volumes:\n      - ${override}\n`
      ),
    ]);

  test("an override that only adds settings draws no findings", () => {
    const results = runComposeFiles([
      source("compose.yaml", healthyBase),
      source(
        "compose.override.yaml",
        "services:\n  web:\n    environment:\n      LOG_LEVEL: debug\n"
      ),
    ]);

    expect(findingsOf(results, "compose.yaml")).toEqual([]);
    expect(findingsOf(results, "compose.override.yaml")).toEqual([]);
  });

  test("the same override judged alone still lacks limits and a restart policy", () => {
    const results = runComposeFiles([
      source(
        "dev/compose.override.yaml",
        "services:\n  web:\n    environment:\n      LOG_LEVEL: debug\n"
      ),
      source("compose.yaml", healthyBase),
    ]);

    expect(findingsOf(results, "dev/compose.override.yaml")).toEqual([
      "docker-doctor/require-resource-limits:2",
      "docker-doctor/require-restart-policy:2",
    ]);
  });

  test("a setting the override resets is reported on the override, at the reset", () => {
    const results = runComposeFiles([
      source("compose.yaml", healthyBase),
      source(
        "compose.override.yaml",
        "services:\n  web:\n    restart: !reset null\n"
      ),
    ]);

    expect(findingsOf(results, "compose.yaml")).toEqual([]);
    expect(findingsOf(results, "compose.override.yaml")).toEqual([
      "docker-doctor/require-restart-policy:3",
    ]);
  });

  test.each([
    [
      "cpus",
      "    cpus: 1\n    restart: always\n",
      "    cpus: !reset null\n",
      "require-resource-limits",
    ],
    [
      "deploy.resources.limits.cpus",
      "    deploy: {resources: {limits: {cpus: '1'}}}\n    restart: always\n",
      "    deploy: {resources: {limits: {cpus: !reset null}}}\n",
      "require-resource-limits",
    ],
    [
      "deploy.restart_policy",
      "    deploy: {restart_policy: {condition: any}}\n    mem_limit: 1g\n",
      "    deploy: {restart_policy: !reset null}\n",
      "require-restart-policy",
    ],
  ])(
    "a reset of %s is reported at the reset too",
    (_name, set, reset, rule) => {
      const results = runComposeFiles([
        source(
          "compose.yaml",
          `services:\n  web:\n    image: nginx:1.27-alpine\n${set}`
        ),
        source("compose.override.yaml", `services:\n  web:\n${reset}`),
      ]);

      expect(findingsOf(results, "compose.yaml")).toEqual([]);
      expect(findingsOf(results, "compose.override.yaml")).toEqual([
        `docker-doctor/${rule}:3`,
      ]);
    }
  );

  test("limits the override replaces with !override are reported at that tag", () => {
    const results = runComposeFiles([
      source("compose.yaml", healthyBase),
      source(
        "compose.override.yaml",
        `services:
  web:
    ports: !override
      - "8080:80"
    deploy: !override
      replicas: 2
`
      ),
    ]);

    expect(findingsOf(results, "compose.yaml")).toEqual([]);
    expect(findingsOf(results, "compose.override.yaml")).toEqual([
      "docker-doctor/require-resource-limits:5",
    ]);
  });

  test("a service the override replaces whole is reported on the override, at the service", () => {
    const results = runComposeFiles([
      source("compose.yaml", healthyBase),
      source(
        "compose.override.yaml",
        "services:\n  web: !override\n    image: nginx:1.27-alpine\n"
      ),
    ]);

    expect(findingsOf(results, "compose.yaml")).toEqual([]);
    expect(findingsOf(results, "compose.override.yaml")).toEqual([
      "docker-doctor/require-resource-limits:2",
      "docker-doctor/require-restart-policy:2",
    ]);
  });

  test("a reset of a setting the base never had leaves the finding on the base", () => {
    const results = runComposeFiles([
      source(
        "compose.yaml",
        "services:\n  web:\n    image: nginx:1.27-alpine\n    mem_limit: 256m\n"
      ),
      source(
        "compose.override.yaml",
        "services:\n  web:\n    restart: !reset\n"
      ),
    ]);

    expect(findingsOf(results, "compose.yaml")).toEqual([
      "docker-doctor/require-restart-policy:2",
    ]);
    expect(findingsOf(results, "compose.override.yaml")).toEqual([]);
  });

  test("a setting the override resets through a merge key is reported", () => {
    const results = runComposeFiles([
      source("compose.yaml", healthyBase),
      source(
        "compose.override.yaml",
        "x-common: &common\n  restart: !reset\nservices:\n  web:\n    <<: *common\n"
      ),
    ]);

    // The tag sits in the anchor, so the merge key that pulls it in stands in.
    expect(findingsOf(results, "compose.yaml")).toEqual([]);
    expect(findingsOf(results, "compose.override.yaml")).toEqual([
      "docker-doctor/require-restart-policy:5",
    ]);
  });

  test("a base service missing a setting is reported once, on the base", () => {
    const results = runComposeFiles([
      source(
        "compose.yaml",
        "services:\n  db:\n    image: postgres:17\n    restart: always\n"
      ),
      source(
        "compose.override.yaml",
        'services:\n  db:\n    ports: ["5432:5432"]\n'
      ),
    ]);

    expect(findingsOf(results, "compose.yaml")).toEqual([
      "docker-doctor/require-resource-limits:2",
    ]);
    expect(findingsOf(results, "compose.override.yaml")).toEqual([]);
  });

  test("a service only the override defines is reported on the override", () => {
    const results = runComposeFiles([
      source("compose.yaml", healthyBase),
      source(
        "compose.override.yaml",
        "services:\n  adminer:\n    image: adminer:4.8.1\n"
      ),
    ]);

    expect(findingsOf(results, "compose.yaml")).toEqual([]);
    expect(findingsOf(results, "compose.override.yaml")).toEqual([
      "docker-doctor/require-resource-limits:2",
      "docker-doctor/require-restart-policy:2",
    ]);
  });

  test("a model declared in the base satisfies a reference in the override", () => {
    const results = runComposeFiles([
      source(
        "compose.yaml",
        `models:
  llm:
    model: ai/smollm2:360M-Q4_K_M
services:
  app:
    image: app:1.0
    restart: always
    mem_limit: 512m
`
      ),
      source(
        "compose.override.yaml",
        "services:\n  app:\n    models: [llm, embed]\n"
      ),
    ]);

    expect(findingsOf(results, "compose.yaml")).toEqual([]);
    expect(findingsOf(results, "compose.override.yaml")).toEqual([
      "docker-doctor/undefined-model-reference:3",
    ]);
  });

  test("an undefined model the override references is reported on the override, at the reference", () => {
    const results = runComposeFiles([
      source(
        "compose.yaml",
        "services:\n  agent:\n    image: busybox:1.36\n    restart: always\n    mem_limit: 64m\n"
      ),
      source(
        "compose.override.yaml",
        "services:\n  agent:\n    models:\n      - nope\n"
      ),
    ]);

    expect(findingsOf(results, "compose.yaml")).toEqual([]);
    expect(findingsOf(results, "compose.override.yaml")).toEqual([
      "docker-doctor/undefined-model-reference:4",
    ]);
  });

  test("an undefined model the base references keeps its line when the override adds another", () => {
    const results = runComposeFiles([
      source(
        "compose.yaml",
        `services:
  agent:
    image: busybox:1.36
    restart: always
    mem_limit: 1g
    models:
      - llm
`
      ),
      source(
        "compose.override.yaml",
        `models:
  other:
    model: ai/smollm2:360M-Q4_K_M
services:
  agent:
    models:
      - other
`
      ),
    ]);

    expect(findingsOf(results, "compose.yaml")).toEqual([
      "docker-doctor/undefined-model-reference:7",
    ]);
    expect(findingsOf(results, "compose.override.yaml")).toEqual([]);
  });

  test("rules that report a risky line still judge the override's own lines", () => {
    const results = runComposeFiles([
      source("compose.yaml", healthyBase),
      source(
        "compose.override.yaml",
        "services:\n  web:\n    image: nginx:latest\n"
      ),
    ]);

    expect(findingsOf(results, "compose.override.yaml")).toEqual([
      "docker-doctor/pin-service-image:3",
    ]);
  });

  test("a one-shot job the override adds and the base waits on needs no restart policy", () => {
    const results = runComposeFiles([
      source("compose.yaml", healthyBase),
      source(
        "compose.override.yaml",
        `services:
  web:
    depends_on:
      seed:
        condition: service_completed_successfully
  seed:
    image: app:1.0
    mem_limit: 256m
`
      ),
    ]);

    expect(findingsOf(results, "compose.yaml")).toEqual([]);
    expect(findingsOf(results, "compose.override.yaml")).toEqual([]);
  });

  test("exposure and privilege the override takes away draw no findings", () => {
    const results = runComposeFiles([
      source(
        "compose.yaml",
        ollamaBase('    privileged: true\n    ports: ["11434:11434"]\n')
      ),
      source(
        "compose.override.yaml",
        `services:
  ollama:
    privileged: !reset null
    ports: !override ["127.0.0.1:11434:11434"]
`
      ),
    ]);

    expect(findingsOf(results, "compose.yaml")).toEqual([]);
    expect(findingsOf(results, "compose.override.yaml")).toEqual([]);
  });

  test("a port the override publishes for the base's image is reported on the override", () => {
    const results = runComposeFiles([
      source("compose.yaml", ollamaBase("")),
      source(
        "compose.override.yaml",
        'services:\n  ollama:\n    ports:\n      - "11434:11434"\n'
      ),
    ]);

    expect(findingsOf(results, "compose.yaml")).toEqual([]);
    expect(findingsOf(results, "compose.override.yaml")).toEqual([
      "docker-doctor/no-exposed-unauthenticated-service:4",
    ]);
  });

  test.each([
    ["privileged: true", "docker-doctor/no-privileged-service"],
    ["use_api_socket: true", "docker-doctor/no-docker-socket-mount"],
    ["ipc: host", "docker-doctor/no-host-namespaces"],
  ])(
    "'%s' the override adds is reported once, on the override",
    (setting, rule) => {
      const results = runComposeFiles([
        source("compose.yaml", healthyBase),
        source("compose.override.yaml", `services:\n  web:\n    ${setting}\n`),
      ]);

      expect(findingsOf(results, "compose.yaml")).toEqual([]);
      expect(findingsOf(results, "compose.override.yaml")).toEqual([
        `${rule}:3`,
      ]);
    }
  );

  test("a risky base entry stays on the base when the override appends to the list", () => {
    const results = runComposeFiles([
      source("compose.yaml", `${healthyBase}    cap_add:\n      - SYS_ADMIN\n`),
      source(
        "compose.override.yaml",
        "services:\n  web:\n    cap_add:\n      - SYS_MODULE\n"
      ),
    ]);

    expect(findingsOf(results, "compose.yaml")).toEqual([
      "docker-doctor/no-weakened-confinement:11",
    ]);
    expect(findingsOf(results, "compose.override.yaml")).toEqual([
      "docker-doctor/no-weakened-confinement:4",
    ]);
  });

  test("a socket mount the base sets stays on the base under an override that does not touch it", () => {
    const results = runComposeFiles([
      source(
        "compose.yaml",
        `${healthyBase}    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n`
      ),
      source("compose.override.yaml", "services:\n  web:\n    pid: host\n"),
    ]);

    expect(findingsOf(results, "compose.yaml")).toEqual([
      "docker-doctor/no-docker-socket-mount:11",
    ]);
    expect(findingsOf(results, "compose.override.yaml")).toEqual([
      "docker-doctor/no-host-namespaces:3",
    ]);
  });

  test("an override mount at the target of a base mount replaces it, and the file that wrote it reports it", () => {
    const socket = "/var/run/docker.sock:/sockets/engine.sock";
    const other = "./fake.sock:/sockets/engine.sock";

    const replaced = mounting(socket, other);

    expect(findingsOf(replaced, "compose.yaml")).toEqual([]);
    expect(findingsOf(replaced, "compose.override.yaml")).toEqual([]);

    const replacing = mounting(other, socket);

    expect(findingsOf(replacing, "compose.yaml")).toEqual([]);
    expect(findingsOf(replacing, "compose.override.yaml")).toEqual([
      "docker-doctor/no-docker-socket-mount:4",
    ]);
  });

  test("an override command replaces the base command", () => {
    const results = runComposeFiles([
      source(
        "compose.yaml",
        `services:
  gateway:
    image: docker/mcp-gateway:v2
    restart: unless-stopped
    mem_limit: 256m
    command: ["--transport=sse", "--allow-unauthenticated"]
    ports:
      - "8811:8811"
`
      ),
      source(
        "compose.override.yaml",
        'services:\n  gateway:\n    command: ["--transport=sse"]\n'
      ),
    ]);

    expect(findingsOf(results, "compose.yaml")).toEqual([]);
    expect(findingsOf(results, "compose.override.yaml")).toEqual([]);
  });

  test("the configured severity applies to findings on the merged service", () => {
    const results = runComposeFiles(
      [
        source("compose.yaml", healthyBase),
        source(
          "compose.override.yaml",
          "services:\n  web:\n    restart: !reset null\n"
        ),
      ],
      { rulesConfig: { "docker-doctor/require-restart-policy": "error" } }
    );

    expect(results.get("compose.override.yaml")?.[0]?.severity).toBe("error");
  });
});

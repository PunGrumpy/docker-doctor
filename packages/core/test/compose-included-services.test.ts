import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { runComposeFiles } from "../src/runners/compose-runner";

const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;

const MISSING_SETTING_RULES = new Set([
  "docker-doctor/require-resource-limits",
  "docker-doctor/require-restart-policy",
]);

// Each missing-setting finding, as `file:line rule`.
const missingSettings = (files: Record<string, string>): string[] =>
  [
    ...runComposeFiles(
      Object.entries(files).map(([file, content]) => ({
        compose: readComposeFile(content, file),
        file,
        locate: createComposeLocator(content),
      }))
    ),
  ].flatMap(([file, diagnostics]) =>
    diagnostics
      .filter(({ rule }) => MISSING_SETTING_RULES.has(rule))
      .map(({ line, rule }) => `${file}:${line} ${rule.split("/")[1]}`)
  );

const INCLUDING_BASE = lines("include:", "  - t1/compose.yaml");

const PORTS_ONLY = lines(
  "services:",
  "  web:",
  '    ports: ["127.0.0.1:8080:80"]'
);

describe("services defined in a file the scan does not read", () => {
  test("an override that adds ports to an included service is not judged", () => {
    expect(
      missingSettings({
        "compose.override.yaml": PORTS_ONLY,
        "compose.yaml": INCLUDING_BASE,
      })
    ).toEqual([]);
  });

  test("a named overlay that adds ports to an included service is not judged", () => {
    expect(
      missingSettings({
        "compose.dev.yaml": PORTS_ONLY,
        "compose.yaml": INCLUDING_BASE,
      })
    ).toEqual([]);
  });

  test("a file that adds ports to a service it includes is not judged", () => {
    expect(
      missingSettings({ "compose.yaml": `${INCLUDING_BASE}${PORTS_ONLY}` })
    ).toEqual([]);
  });

  test("an override service with its own image is judged when the base has include", () => {
    expect(
      missingSettings({
        "compose.override.yaml": lines(
          "services:",
          "  api:",
          "    image: myorg/api:1.0.0"
        ),
        "compose.yaml": INCLUDING_BASE,
      })
    ).toEqual([
      "compose.override.yaml:2 require-resource-limits",
      "compose.override.yaml:2 require-restart-policy",
    ]);
  });

  test("an override service is judged as before when the base has no include", () => {
    expect(
      missingSettings({
        "compose.override.yaml": PORTS_ONLY,
        "compose.yaml": lines(
          "services:",
          "  api:",
          "    image: myorg/api:1.0.0",
          "    restart: unless-stopped",
          "    mem_limit: 256m"
        ),
      })
    ).toEqual([
      "compose.override.yaml:2 require-resource-limits",
      "compose.override.yaml:2 require-restart-policy",
    ]);
  });

  test("a service with its own image that extends another file is judged when the base has include", () => {
    expect(
      missingSettings({
        "compose.yaml": lines(
          "include:",
          "  - t1/compose.yaml",
          "services:",
          "  api:",
          "    image: myorg/api:1.0.0",
          "    extends: {file: common.yaml, service: app}"
        ),
      })
    ).toEqual([
      "compose.yaml:4 require-resource-limits",
      "compose.yaml:4 require-restart-policy",
    ]);
  });
});

// Every finding of one file, as `rule:line`.
const findingsIn = (files: Record<string, string>, target: string): string[] =>
  (
    runComposeFiles(
      Object.entries(files).map(([file, content]) => ({
        compose: readComposeFile(content, file),
        file,
        locate: createComposeLocator(content),
      }))
    ).get(target) ?? []
  ).map(({ line, rule }) => `${rule.split("/")[1]}:${line}`);

const INCLUDED_MIGRATE = lines(
  "services:",
  "  migrate: {image: myorg/migrate:1.0, mem_limit: 256m}"
);

const LLM_PROVIDER = [
  "  llm:",
  "    provider: {type: model, options: {model: ai/gemma3:4B-Q4_0}}",
];

const APP_WITH_MISSING_MODEL =
  "  app: {image: myorg/app:latest, restart: unless-stopped, mem_limit: 256m, models: [missing_model]}";

const BASE_WITH_BUILDER = lines(
  "include: [t1/compose.yaml]",
  "services:",
  "  builder: {image: myorg/app:latest, build: ., restart: unless-stopped, mem_limit: 256m}"
);

const COMMON = lines("services:", "  base: {image: nginx:1.27}");

describe("services that have neither image nor build of their own", () => {
  test("a provider service does not pair a standalone overlay with its base", () => {
    expect(
      findingsIn(
        {
          "compose.dev.yaml": lines(
            "services:",
            ...LLM_PROVIDER,
            "  migrate: {image: myorg/migrate:1.0, mem_limit: 256m}"
          ),
          "compose.yaml": lines(
            "include: [t1/compose.yaml]",
            "services:",
            "  app:",
            "    image: myorg/app:1.0",
            "    restart: unless-stopped",
            "    mem_limit: 256m",
            "    depends_on: {migrate: {condition: service_completed_successfully}}"
          ),
          "t1/compose.yaml": INCLUDED_MIGRATE,
        },
        "compose.dev.yaml"
      )
    ).toEqual(["require-restart-policy:4"]);
  });

  test("a provider service keeps the other findings of a standalone overlay", () => {
    expect(
      findingsIn(
        {
          "compose.dev.yaml": lines(
            "services:",
            ...LLM_PROVIDER,
            APP_WITH_MISSING_MODEL
          ),
          "compose.yaml": BASE_WITH_BUILDER,
          "t1/compose.yaml": INCLUDED_MIGRATE,
        },
        "compose.dev.yaml"
      )
    ).toEqual(["pin-service-image:4", "undefined-model-reference:4"]);
  });

  test("a service that extends another file is judged as written when the base has include", () => {
    expect(
      findingsIn(
        {
          "common.yaml": COMMON,
          "compose.yaml": lines(
            "include: [t1/compose.yaml]",
            "services:",
            "  api:",
            "    extends: {file: common.yaml, service: base}"
          ),
          "t1/compose.yaml": INCLUDED_MIGRATE,
        },
        "compose.yaml"
      )
    ).toEqual(["require-resource-limits:3", "require-restart-policy:3"]);
  });

  test("a service that extends another file does not pair a standalone overlay with its base", () => {
    expect(
      findingsIn(
        {
          "common.yaml": COMMON,
          "compose.dev.yaml": lines(
            "services:",
            "  worker:",
            "    extends: {file: common.yaml, service: base}",
            APP_WITH_MISSING_MODEL
          ),
          "compose.yaml": BASE_WITH_BUILDER,
          "t1/compose.yaml": INCLUDED_MIGRATE,
        },
        "compose.dev.yaml"
      )
    ).toEqual([
      "require-resource-limits:2",
      "require-restart-policy:2",
      "pin-service-image:4",
      "undefined-model-reference:4",
    ]);
  });
});

const chainEndingInFile = (leafExtends: string): string[] => [
  "  mid:",
  "    extends: {file: common.yaml, service: base}",
  "  leaf:",
  `    extends: ${leafExtends}`,
];

describe.each([
  ["string", "mid"],
  ["mapping", "{service: mid}"],
])("a same-file %s extends chain that ends in another file", (_form, leaf) => {
  test("is judged in the base", () => {
    expect(
      findingsIn(
        {
          "common.yaml": COMMON,
          "compose.yaml": lines(
            "include: [t1/compose.yaml]",
            "services:",
            ...chainEndingInFile(leaf),
            "  app:",
            "    image: myorg/app:latest",
            "    restart: unless-stopped",
            "    mem_limit: 256m"
          ),
          "t1/compose.yaml": INCLUDED_MIGRATE,
        },
        "compose.yaml"
      )
    ).toEqual([
      "require-resource-limits:3",
      "require-resource-limits:5",
      "require-restart-policy:3",
      "require-restart-policy:5",
      "pin-service-image:8",
    ]);
  });

  test("is judged in the override", () => {
    expect(
      findingsIn(
        {
          "common.yaml": COMMON,
          "compose.override.yaml": lines(
            "services:",
            ...chainEndingInFile(leaf)
          ),
          "compose.yaml": BASE_WITH_BUILDER,
          "t1/compose.yaml": INCLUDED_MIGRATE,
        },
        "compose.override.yaml"
      )
    ).toEqual([
      "require-resource-limits:2",
      "require-resource-limits:4",
      "require-restart-policy:2",
      "require-restart-policy:4",
    ]);
  });

  test("does not pair a standalone overlay with its base", () => {
    expect(
      findingsIn(
        {
          "common.yaml": COMMON,
          "compose.dev.yaml": lines(
            "services:",
            ...chainEndingInFile(leaf),
            APP_WITH_MISSING_MODEL
          ),
          "compose.yaml": BASE_WITH_BUILDER,
          "t1/compose.yaml": INCLUDED_MIGRATE,
        },
        "compose.dev.yaml"
      )
    ).toEqual([
      "require-resource-limits:2",
      "require-resource-limits:4",
      "require-restart-policy:2",
      "require-restart-policy:4",
      "pin-service-image:6",
      "undefined-model-reference:6",
    ]);
  });
});

test("a template that another service extends does not pair a standalone overlay with its base", () => {
  expect(
    findingsIn(
      {
        "compose.dev.yaml": lines(
          "services:",
          "  tpl: {profiles: [never], restart: unless-stopped}",
          "  worker: {extends: tpl, image: nginx:1.27, mem_limit: 256m}",
          APP_WITH_MISSING_MODEL
        ),
        "compose.yaml": BASE_WITH_BUILDER,
        "t1/compose.yaml": INCLUDED_MIGRATE,
      },
      "compose.dev.yaml"
    )
  ).toEqual([
    "require-resource-limits:2",
    "pin-service-image:4",
    "undefined-model-reference:4",
  ]);
});

const INCLUDED_WEB = lines(
  "services:",
  "  web:",
  "    image: nginx:1.27",
  "    restart: always",
  "    deploy:",
  "      resources:",
  '        limits: {cpus: "0.5", memory: 256M}'
);

describe("a service whose settings the override takes away from an included service", () => {
  test.each([
    ["compose.override.yaml", "restart: !reset null"],
    ["compose.override.yaml", "deploy: !reset {}"],
    ["compose.dev.yaml", "restart: !reset null"],
  ])("is judged in %s with %s", (overlay, removal) => {
    expect(
      findingsIn(
        {
          [overlay]: lines("services:", "  web:", `    ${removal}`),
          "compose.yaml": INCLUDING_BASE,
          "t1/compose.yaml": INCLUDED_WEB,
        },
        overlay
      )
    ).toEqual(["require-resource-limits:2", "require-restart-policy:2"]);
  });
});

test("a service another file's service extends by name still only adds to the included one", () => {
  expect(
    findingsIn(
      {
        "compose.override.yaml": lines(
          "services:",
          "  web:",
          '    ports: ["127.0.0.1:8080:80"]',
          "  api:",
          "    extends: {file: common.yaml, service: web}"
        ),
        "compose.yaml": INCLUDING_BASE,
        "t1/compose.yaml": INCLUDED_WEB,
      },
      "compose.override.yaml"
    )
  ).toEqual(["require-resource-limits:4", "require-restart-policy:4"]);
});
